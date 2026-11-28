/**
 * Runs a Tyrell deployment on one always-on server (used for Railway; see deploy/README.md):
 *   1. TYRELL_HOME on the persistent volume is seeded once from TYRELL_SEED_DIR (encrypted keystores,
 *      encrypted memory blobs, config, deployment file) and its paths are pointed at TYRELL_HOME.
 *   2. Each role's passphrase comes from a secret variable TYRELL_PASS_<ROLE> and is written to
 *      TYRELL_HOME/pass.d/<role> (0600); it is never in the image or the seed.
 *   3. The signer, control (with the read-only view API on $PORT for the hosted console) and the
 *      sentinel run as child processes and are restarted with backoff if one exits.
 * Nothing here holds a secret in source: the seed is ciphertext and the passphrases are platform secrets.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HOME = resolve(process.env.TYRELL_HOME ?? "/data/tyrell");
const SEED = process.env.TYRELL_SEED_DIR ? resolve(process.env.TYRELL_SEED_DIR) : undefined;
const ROOT = resolve(import.meta.dirname, "..");
const log = (s: string) => console.log(`[serve] ${s}`);

function seed() {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (!existsSync(join(HOME, "config.json"))) {
    if (!SEED || !existsSync(join(SEED, "config.json"))) throw new Error(`no ${HOME}/config.json and no seed in TYRELL_SEED_DIR`);
    cpSync(SEED, HOME, { recursive: true });
    log(`seeded ${HOME} from ${SEED}`);
  }
  // paths inside config.json are absolute: point them at this machine's TYRELL_HOME
  const cfgPath = join(HOME, "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { store?: { kind: string; dir?: string }; deploymentFile?: string; chainId: number };
  if (cfg.store?.kind === "dir") cfg.store.dir = join(HOME, "blobs");
  cfg.deploymentFile = join(HOME, `deployment-${cfg.chainId}.json`);
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  // the checks refuse group- or world-readable key material
  for (const dir of ["keys", "blobs"]) {
    const d = join(HOME, dir);
    if (!existsSync(d)) continue;
    chmodSync(d, 0o700);
    for (const f of readdirSync(d)) chmodSync(join(d, f), 0o600);
  }
  for (const f of ["config.json", "api-token", `deployment-${cfg.chainId}.json`]) if (existsSync(join(HOME, f))) chmodSync(join(HOME, f), 0o600);
  // passphrases: platform secrets -> pass.d/<role>, 0600
  const pass = join(HOME, "pass.d");
  mkdirSync(pass, { recursive: true, mode: 0o700 });
  chmodSync(pass, 0o700);
  let n = 0;
  for (const [k, v] of Object.entries(process.env)) {
    const m = /^TYRELL_PASS_([A-Z]+)$/.exec(k);
    if (!m || !v) continue;
    writeFileSync(join(pass, m[1]!.toLowerCase()), v, { mode: 0o600 });
    chmodSync(join(pass, m[1]!.toLowerCase()), 0o600);
    n++;
  }
  log(`${n} passphrase(s) written to pass.d`);
}

type Proc = { name: string; args: string[]; env?: Record<string, string>; child?: ChildProcess; restarts: number };

function start(p: Proc) {
  const child = spawn(join(ROOT, "node_modules/.bin/tsx"), ["--disable-warning=ExperimentalWarning", join(ROOT, "apps/cli/src/main.ts"), ...p.args], {
    cwd: ROOT,
    env: { ...process.env, TYRELL_HOME: HOME, ...p.env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  p.child = child;
  log(`started ${p.name} (pid ${child.pid})`);
  child.on("exit", (code, signal) => {
    if (stopping) return;
    p.restarts++;
    const wait = Math.min(60_000, 1_000 * 2 ** Math.min(p.restarts, 6));
    log(`${p.name} exited (${signal ?? code}); restarting in ${wait / 1000} s`);
    setTimeout(() => start(p), wait);
  });
}

let stopping = false;
const procs: Proc[] = [
  { name: "signer", args: ["signer", "start"], restarts: 0 },
  {
    name: "control",
    args: ["control", "start"],
    // the hosted console reaches the view API through the platform's public domain on $PORT
    env: { TYRELL_API_PORT: process.env.PORT ?? process.env.TYRELL_API_PORT ?? "7878", TYRELL_API_LISTEN: process.env.TYRELL_API_LISTEN ?? "0.0.0.0" },
    restarts: 0,
  },
  { name: "sentinel", args: ["ingest", "start"], restarts: 0 },
];

seed();
for (const [i, p] of procs.entries()) setTimeout(() => start(p), i * 3_000); // the signer's socket first, then control
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    stopping = true;
    log(`${sig}: stopping`);
    for (const p of procs) p.child?.kill("SIGTERM");
    setTimeout(() => process.exit(0), 5_000).unref();
  });
