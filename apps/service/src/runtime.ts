import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Sealer } from "./crypto.js";
import type { AccountRecord, Role } from "./store.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const MAIN = join(ROOT, "apps/cli/src/main.ts");

/** Which keys each process may open (apps/cli PROCESS_KEYS): only those passphrases reach it. */
export const PROCESS_ROLES = {
  signer: ["signer"],
  control: ["control", "submitter", "data"],
  sentinel: ["wallet"],
  user: ["user"],
  steward: ["agent"],
  setup: ["user", "agent", "wallet", "control", "submitter", "signer", "data"],
} as const satisfies Record<string, readonly Role[]>;
export type ProcessKind = keyof typeof PROCESS_ROLES;

/** Variables a child process never inherits: the service's own credentials and any stray passphrases. */
const NEVER_INHERIT = /^(TYRELL_SERVICE_|TYRELL_PASS_|KEYSTORE_PASSPHRASE_FILE|TYRELL_API_TOKEN$|TYRELL_INSECURE_SHARED_KEYS$|TYRELL_HOME$|TYRELL_DB$)/;

export interface RuntimeOptions {
  sealer: Sealer;
  /** Where passphrase files live while the service runs (not the data volume): TYRELL_RUN_DIR. */
  runDir?: string;
  /** Extra variables for every child (tests: QIE_RPC_URLS, TYRELL_SCRYPT_N, LLM_*). */
  env?: Record<string, string>;
  log?: (s: string) => void;
}

export class Runtime {
  readonly runDir: string;
  private readonly log: (s: string) => void;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly o: RuntimeOptions) {
    this.runDir = resolve(o.runDir ?? join(tmpdir(), "tyrell-run"));
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    chmodSync(this.runDir, 0o700);
    this.log = o.log ?? ((s) => console.log(`[service] ${s}`));
  }

  /**
   * Writes `roles`' passphrases (unsealed) to 0600 files under the run directory and returns
   * KEYSTORE_PASSPHRASE_FILE_<ROLE> for each. Other roles get no variable, so the CLI's key-isolation
   * check finds no foreign key it could open.
   */
  passEnv(rec: AccountRecord, roles: readonly Role[], plain?: Partial<Record<Role, string>>): Record<string, string> {
    const dir = join(this.runDir, rec.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const env: Record<string, string> = {};
    for (const role of roles) {
      const value = plain?.[role] ?? (rec.sealed?.pass[role] !== undefined ? this.o.sealer.open(rec.sealed.pass[role]!, `${rec.id}:pass:${role}`) : undefined);
      if (value === undefined) throw new Error(`account ${rec.id} has no passphrase for ${role}`);
      const file = join(dir, role);
      writeFileSync(file, value, { mode: 0o600 });
      chmodSync(file, 0o600);
      env[`KEYSTORE_PASSPHRASE_FILE_${role.toUpperCase()}`] = file;
    }
    return env;
  }

  /** The environment of one child process for one account. */
  env(rec: AccountRecord, home: string, kind: ProcessKind, extra: Record<string, string> = {}, plain?: Partial<Record<Role, string>>): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!NEVER_INHERIT.test(k)) base[k] = v;
    return {
      ...base,
      ...this.o.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim(),
      TYRELL_HOME: home,
      ...this.passEnv(rec, PROCESS_ROLES[kind], plain),
      ...extra,
    };
  }

  /**
   * Runs one CLI command for an account (`tyrell <args>`) and returns its JSON output. Commands for one
   * account run one at a time, so two never race for the same key's nonce.
   */
  cli<T = unknown>(rec: AccountRecord, home: string, kind: ProcessKind, args: string[], o: { timeoutMs?: number; env?: Record<string, string>; plain?: Partial<Record<Role, string>> } = {}): Promise<T> {
    const prev = this.queues.get(rec.id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.cliNow<T>(rec, home, kind, args, o));
    this.queues.set(rec.id, run);
    return run;
  }

  private cliNow<T>(rec: AccountRecord, home: string, kind: ProcessKind, args: string[], o: { timeoutMs?: number; env?: Record<string, string>; plain?: Partial<Record<Role, string>> }): Promise<T> {
    return new Promise((resolveP, reject) => {
      const p = spawn(TSX, [MAIN, ...args], { cwd: ROOT, env: this.env(rec, home, kind, o.env, o.plain), stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const cap = 4 * 1024 * 1024;
      p.stdout.on("data", (b: Buffer) => (out = (out + b.toString()).slice(-cap)));
      p.stderr.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-cap)));
      const timer = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs ?? 120_000);
      p.on("close", (code, signal) => {
        clearTimeout(timer);
        if (signal === "SIGKILL") return reject(new CliError("the operation timed out"));
        if (code !== 0) return reject(new CliError(lastError(err)));
        try {
          resolveP((out.trim() ? JSON.parse(out) : {}) as T);
        } catch {
          resolveP({ output: out.trim() } as T);
        }
      });
    });
  }

  /** The account's control view-API token (unsealed, for the child process and the gateway's proxy). */
  apiToken(rec: AccountRecord): string {
    if (!rec.sealed) throw new Error(`account ${rec.id} has no sealed secrets`);
    return this.o.sealer.open(rec.sealed.apiToken, `${rec.id}:api-token`);
  }

  /** Deletes an account's unsealed passphrase files (when it stops or is removed). */
  forget(id: string): void {
    rmSync(join(this.runDir, id), { recursive: true, force: true });
  }
}

export class CliError extends Error {}

/** The CLI's own error line, without stack traces or paths into the run directory. */
function lastError(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("at ") && !/^\(node:\d+\)|^\(Use `node/.test(l));
  const e = [...lines].reverse().find((l) => /^error:/i.test(l)) ?? lines.at(-1) ?? "the command failed";
  return e.replace(/^error:\s*/i, "").slice(0, 500);
}

interface Proc {
  name: "signer" | "control" | "sentinel";
  args: string[];
  kind: ProcessKind;
  extra: Record<string, string>;
  child?: ChildProcess;
  restarts: number;
  timer?: NodeJS.Timeout;
}

/** Runs one hosted account's signer, control and sentinel, restarting any that exits (with backoff). */
export class AccountProcesses {
  private procs: Proc[] = [];
  private stopping = false;

  constructor(
    private readonly rt: Runtime,
    private readonly rec: AccountRecord,
    private readonly home: string,
    private readonly log: (s: string) => void = (s) => console.log(`[service] ${s}`),
  ) {}

  start(): void {
    const apiToken = this.rt.apiToken(this.rec);
    this.procs = [
      { name: "signer", args: ["signer", "start"], kind: "signer", extra: {}, restarts: 0 },
      {
        name: "control",
        args: ["control", "start"],
        kind: "control",
        extra: { TYRELL_API_PORT: String(this.rec.port), TYRELL_API_LISTEN: "127.0.0.1", TYRELL_API_TOKEN: apiToken },
        restarts: 0,
      },
      { name: "sentinel", args: ["ingest", "start"], kind: "sentinel", extra: {}, restarts: 0 },
    ];
    this.procs.forEach((p, i) => (p.timer = setTimeout(() => this.spawn(p), i * 1_500)));
  }

  private spawn(p: Proc): void {
    if (this.stopping) return;
    const child = spawn(TSX, [MAIN, ...p.args], { cwd: ROOT, env: this.rt.env(this.rec, this.home, p.kind, p.extra), stdio: ["ignore", "pipe", "pipe"] });
    p.child = child;
    const tag = `${this.rec.id} ${p.name}`;
    const relay = (b: Buffer) => {
      for (const line of b.toString().split("\n")) if (line.trim()) this.log(`${tag}: ${line.slice(0, 1000)}`);
    };
    child.stdout?.on("data", relay);
    child.stderr?.on("data", relay);
    child.on("exit", (code, signal) => {
      if (this.stopping) return;
      p.restarts++;
      const wait = Math.min(60_000, 1_000 * 2 ** Math.min(p.restarts, 6));
      this.log(`${tag} exited (${signal ?? code}); restarting in ${wait / 1000} s`);
      p.timer = setTimeout(() => this.spawn(p), wait);
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(
      this.procs.map(
        (p) =>
          new Promise<void>((r) => {
            if (p.timer) clearTimeout(p.timer);
            if (!p.child || p.child.exitCode !== null || p.child.signalCode !== null) return r();
            p.child.once("exit", () => r());
            p.child.kill("SIGTERM");
            setTimeout(() => {
              p.child?.kill("SIGKILL");
              r();
            }, 5_000).unref();
          }),
      ),
    );
  }
}
