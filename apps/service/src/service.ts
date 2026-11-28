import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { formatEther, parseEther, type Address, type Hex } from "viem";
import { laneRegistryAbi, memoryAnchorAbi } from "@tyrell/chain";
import { randomId, randomSecret, type Sealer } from "./crypto.js";
import { migrateLegacyHome } from "./migrate.js";
import { AccountProcesses, Runtime } from "./runtime.js";
import { ROLES, ServiceStore, type AccountRecord, type Addresses, type DeploymentInput, type Role } from "./store.js";
import { checksum, clientsFor, networkOf, rpcsFor, verifyDeployment } from "./verify.js";

export interface ServiceOptions {
  dataDir: string;
  sealer: Sealer;
  /** QIE chain ids only, unless true (tests: anvil 31337, http:// and private link URLs). */
  allowLocal?: boolean;
  /** First 127.0.0.1 port for accounts' view APIs. */
  portBase?: number;
  runDir?: string;
  /** Extra variables for every child process (tests). */
  env?: Record<string, string>;
  /** The single-account home to import on start (default: <dataDir>/tyrell). */
  legacyHome?: string;
  log?: (s: string) => void;
}

/** A user-facing failure: the gateway answers `status` with `error` (and `detail`). */
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

const MAX_DRAFTS = 3;
const LOW_GAS = parseEther(process.env.TYRELL_LOW_GAS ?? "0.05");

export class TyrellService {
  readonly store: ServiceStore;
  readonly rt: Runtime;
  private readonly running = new Map<string, AccountProcesses>();
  private readonly log: (s: string) => void;

  constructor(private readonly o: ServiceOptions) {
    this.store = new ServiceStore(o.dataDir);
    this.log = o.log ?? ((s) => console.log(`[service] ${s}`));
    this.rt = new Runtime({ sealer: o.sealer, ...(o.runDir ? { runDir: o.runDir } : {}), ...(o.env ? { env: o.env } : {}), log: this.log });
  }

  private get allowLocal() {
    return !!this.o.allowLocal;
  }

  /** Imports the single-account home if there is one, then starts every active hosted account. */
  async start(): Promise<void> {
    await migrateLegacyHome(this.o.legacyHome ?? join(this.o.dataDir, "tyrell"), this.store, this.o.sealer, this.o.portBase ?? 9100, process.env, this.log);
    for (const a of this.store.list()) if (a.mode === "hosted" && a.status === "active") this.run(a);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.running.values()].map((p) => p.stop()));
    this.running.clear();
    for (const a of this.store.list()) this.rt.forget(a.id);
  }

  private run(a: AccountRecord): void {
    if (this.running.has(a.id)) return;
    const p = new AccountProcesses(this.rt, a, this.store.home(a.id), this.log);
    this.running.set(a.id, p);
    p.start();
  }

  me(owner: Address) {
    return {
      accounts: this.store.byOwner(owner).map((a) => ({
        id: a.id,
        mode: a.mode,
        chainId: a.chainId,
        status: a.status,
        createdAt: a.createdAt,
        ...(a.deployment ? { deployment: a.deployment } : {}),
        ...(a.addresses ? { addresses: a.addresses } : {}),
        ...(a.acct ? { acct: a.acct } : {}),
        ...(a.link ? { link: { url: this.o.sealer.open(a.link.url, `${a.id}:link-url`) } } : {}),
        ...(a.error ? { error: a.error } : {}),
      })),
    };
  }

  /** A hosted draft: seven fresh keys (sealed passphrases) and an account id, nothing on-chain yet. */
  async createHosted(owner: Address, chainId: number) {
    let network: ReturnType<typeof networkOf>;
    try {
      network = networkOf(chainId, this.allowLocal);
    } catch (e) {
      throw new ServiceError(400, (e as Error).message);
    }
    if (this.store.byOwner(owner).filter((a) => a.status === "draft").length >= MAX_DRAFTS) {
      throw new ServiceError(429, `you already have ${MAX_DRAFTS} unfinished accounts: finish or delete one first`);
    }
    const id = randomId();
    const plain = Object.fromEntries(ROLES.map((r) => [r, randomSecret(24)])) as Record<Role, string>;
    const rec: AccountRecord = {
      id,
      owner,
      mode: "hosted",
      chainId,
      status: "draft",
      createdAt: new Date().toISOString(),
      sealed: {
        pass: Object.fromEntries(ROLES.map((r) => [r, this.o.sealer.seal(plain[r], `${id}:pass:${r}`)])),
        apiToken: this.o.sealer.seal(randomSecret(32), `${id}:api-token`),
      },
    };
    const home = this.store.home(id);
    const args = ["setup", "keys", "--network", network, ...(network === "local" ? ["--chain-id", String(chainId)] : [])];
    try {
      await this.rt.cli(rec, home, "setup", args, { plain, timeoutMs: 180_000 });
    } catch (e) {
      rmSync(home, { recursive: true, force: true });
      this.rt.forget(id);
      throw new ServiceError(500, `could not create the account's keys: ${(e as Error).message}`);
    }
    this.rt.forget(id);
    const addresses = JSON.parse(readFileSync(join(home, "keys", "addresses.json"), "utf8")) as Record<string, string>;
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { acct: Hex };
    rec.addresses = Object.fromEntries(Object.entries(addresses).map(([k, v]) => [k, checksum(v)])) as Addresses;
    rec.acct = cfg.acct;
    this.store.put(rec);
    this.log(`created draft ${id} for ${owner} on chain ${chainId}`);
    return { id, chainId, acct: rec.acct, addresses: rec.addresses };
  }

  async deleteDraft(owner: Address, id: string) {
    const a = this.mine(owner, id);
    if (a.status === "active") throw new ServiceError(409, "only an unfinished account can be deleted here");
    this.store.remove(id);
    rmSync(this.store.home(id), { recursive: true, force: true });
    this.rt.forget(id);
    return { deleted: id };
  }

  /**
   * Archives an active account: its processes stop and the console stops showing it (it shows only active
   * accounts), but nothing is deleted. Its contracts, memories and keys stay as they are; unarchive undoes it.
   */
  async archive(owner: Address, id: string) {
    const a = this.mine(owner, id);
    if (a.status !== "active") throw new ServiceError(409, "only an active account can be archived");
    const p = this.running.get(id);
    this.running.delete(id);
    await p?.stop();
    this.store.put({ ...a, status: "archived" });
    this.log(`archived ${id} for ${owner}`);
    return { archived: id };
  }

  async unarchive(owner: Address, id: string) {
    const a = this.mine(owner, id);
    if (a.status !== "archived") throw new ServiceError(409, "this account is not archived");
    const next = { ...a, status: "active" as const };
    this.store.put(next);
    if (next.mode === "hosted") this.run(next);
    this.log(`unarchived ${id} for ${owner}`);
    return { active: id };
  }

  /** Checks the owner's deployment on-chain, then writes it and starts the account's processes. */
  async activate(owner: Address, id: string, d: DeploymentInput) {
    const a = this.mine(owner, id);
    if (a.mode !== "hosted") throw new ServiceError(409, "a linked account runs on its owner's machine");
    if (a.status === "active") throw new ServiceError(409, "this account is already active");
    const home = this.store.home(id);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { rpcs: string[]; chainId: number };
    const dep: DeploymentInput = {
      laneRegistry: checksum(d.laneRegistry),
      memoryAnchor: checksum(d.memoryAnchor),
      tyrellLedger: checksum(d.tyrellLedger),
      guardedVault: checksum(d.guardedVault),
      token: checksum(d.token),
      startBlock: String(BigInt(d.startBlock)),
    };
    const failures = await verifyDeployment(a, dep, cfg.rpcs);
    if (failures.length) throw new ServiceError(422, "the deployment does not check out", failures);
    writeFileSync(
      join(home, `deployment-${a.chainId}.json`),
      `${JSON.stringify({ chainId: a.chainId, startBlock: Number(dep.startBlock), owner: a.owner, acct: a.acct, laneRegistry: dep.laneRegistry, memoryAnchor: dep.memoryAnchor, tyrellLedger: dep.tyrellLedger, guardedVault: dep.guardedVault, token: dep.token }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const next: AccountRecord = { ...a, deployment: dep, status: "active", activatedAt: new Date().toISOString(), port: this.store.nextPort(this.o.portBase ?? 9100) };
    delete next.error;
    this.store.put(next);
    this.run(next);
    this.log(`activated ${id}`);
    return { id, status: "active" as const };
  }

  /** A self-hosted account (CLI on the owner's machine): its control's view API, checked and stored sealed. */
  async link(owner: Address, url: string, token: string) {
    const base = await this.checkLinkUrl(url);
    const view = await this.fetchView(base, token).catch((e: Error) => {
      throw new ServiceError(422, `could not read the view at ${base}: ${e.message}`);
    });
    const chainId = Number(view.chainId);
    let rpcs: string[];
    try {
      rpcs = rpcsFor(chainId, this.allowLocal, { ...process.env, ...this.o.env });
    } catch (e) {
      throw new ServiceError(422, (e as Error).message);
    }
    const [pub] = clientsFor(rpcs);
    const contracts = (view.contracts ?? {}) as Record<string, string>;
    let registry = contracts.laneRegistry as Address | undefined;
    if (!registry && contracts.memoryAnchor) registry = (await pub.readContract({ address: contracts.memoryAnchor as Address, abi: memoryAnchorAbi, functionName: "registry" })) as Address;
    if (!registry) throw new ServiceError(422, "the view does not name its contracts");
    const onChainOwner = (await pub.readContract({ address: registry, abi: laneRegistryAbi, functionName: "owner" })) as Address;
    if (onChainOwner.toLowerCase() !== owner.toLowerCase()) throw new ServiceError(403, `that deployment's owner is ${onChainOwner}, not your wallet`);
    const existing = this.store.byOwner(owner).find((a) => a.mode === "linked" && a.link && this.o.sealer.open(a.link.url, `${a.id}:link-url`) === base);
    const id = existing?.id ?? randomId();
    const rec: AccountRecord = {
      id,
      owner,
      mode: "linked",
      chainId,
      status: "active",
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      activatedAt: new Date().toISOString(),
      link: { url: this.o.sealer.seal(base, `${id}:link-url`), token: this.o.sealer.seal(token, `${id}:link-token`) },
    };
    this.store.put(rec);
    return { id, mode: "linked" as const, chainId, status: "active" as const };
  }

  /** The account's view document: from its own control (hosted) or its owner's (linked). */
  async view(owner: Address, id: string): Promise<Record<string, unknown>> {
    const a = this.active(owner, id);
    if (a.mode === "linked") {
      const base = this.o.sealer.open(a.link!.url, `${a.id}:link-url`);
      await this.checkLinkUrl(base);
      return this.fetchView(base, this.o.sealer.open(a.link!.token, `${a.id}:link-token`)).catch((e: Error) => {
        throw new ServiceError(502, `your Tyrell did not answer: ${e.message}`);
      });
    }
    return this.fetchView(`http://127.0.0.1:${a.port}`, this.rt.apiToken(a)).catch((e: Error) => {
      throw new ServiceError(503, `the account's control process is starting or unavailable (${e.message})`);
    });
  }

  async balance(owner: Address, id: string) {
    const a = this.active(owner, id, "hosted");
    const cfg = JSON.parse(readFileSync(join(this.store.home(a.id), "config.json"), "utf8")) as { rpcs: string[] };
    const [pub] = clientsFor(cfg.rpcs);
    const [submitter, signer] = await Promise.all([pub.getBalance({ address: a.addresses!.submitter }), pub.getBalance({ address: a.addresses!.signer })]);
    return {
      submitter: { address: a.addresses!.submitter, balance: formatEther(submitter), low: submitter < LOW_GAS },
      signer: { address: a.addresses!.signer, balance: formatEther(signer), low: signer < LOW_GAS },
      lowThreshold: formatEther(LOW_GAS),
    };
  }

  say(owner: Address, id: string, text: string) {
    return this.op(owner, id, "user", ["say", text]);
  }

  /** A QIE ID's address, only if that address reverse-resolves to the same name (spec T-09). */
  async resolveQieId(owner: Address, id: string, qieId: string): Promise<{ name: string; address: Address }> {
    const r = (await this.op(owner, id, "user", ["resolve", qieId], 60_000)) as { name?: string; address?: string };
    if (typeof r?.address !== "string" || typeof r.name !== "string") throw new ServiceError(422, `could not resolve ${qieId}`);
    return { name: r.name, address: checksum(r.address as Address) };
  }

  async addPayee(owner: Address, id: string, p: { label: string; address?: Address; qieId?: string; capPerTx: string; capPerDay: string }) {
    if (p.qieId) {
      // resolve first (and show the user the address), then the CLI resolves again and must get the same one
      const { name, address } = await this.resolveQieId(owner, id, p.qieId);
      const added = await this.op(owner, id, "user", ["payee", "add", "--label", p.label, "--qie-id", name, "--cap", p.capPerTx, "--daily", p.capPerDay, "--confirm", address.slice(-6)]);
      return { ...(typeof added === "object" && added ? added : {}), qieId: name, address };
    }
    const addr = checksum(p.address!);
    return this.op(owner, id, "user", ["payee", "add", "--label", p.label, "--address", addr, "--cap", p.capPerTx, "--daily", p.capPerDay, "--confirm", addr.slice(-6)]);
  }

  removePayee(owner: Address, id: string, label: string) {
    return this.op(owner, id, "user", ["payee", "remove", label]);
  }

  steward(owner: Address, id: string, message: string) {
    const env = { ...process.env, ...this.o.env };
    if (!env.FORTYTWO_API_KEY && !(env.LLM_BASE_URL && env.LLM_API_KEY && env.LLM_MODEL)) {
      throw new ServiceError(503, "the agent needs a model: set FORTYTWO_API_KEY on the service");
    }
    return this.op(owner, id, "steward", ["steward", message], 300_000);
  }

  quarantine(owner: Address, id: string, q: { type: "source" | "memory" | "turn" | "signer-window"; value: string; reason: string; preview?: boolean }) {
    const flag = { source: "--source", memory: "--memory", turn: "--turn", "signer-window": "--signer-window" }[q.type];
    return this.op(owner, id, "user", ["quarantine", flag, q.value, "--reason", q.reason, q.preview ? "--preview" : "--yes"]);
  }

  release(owner: Address, id: string, seedId: number, reason: string) {
    return this.op(owner, id, "user", ["release", String(seedId), "--reason", reason]);
  }

  private async op(owner: Address, id: string, kind: "user" | "steward", args: string[], timeoutMs = 120_000) {
    const a = this.active(owner, id, "hosted");
    try {
      return await this.rt.cli(a, this.store.home(a.id), kind, args, { timeoutMs });
    } catch (e) {
      throw new ServiceError(422, (e as Error).message);
    }
  }

  private mine(owner: Address, id: string): AccountRecord {
    const a = this.store.owned(id, owner);
    if (!a) throw new ServiceError(404, "no such account");
    return a;
  }

  private active(owner: Address, id: string, mode?: "hosted"): AccountRecord {
    const a = this.mine(owner, id);
    if (a.status !== "active") throw new ServiceError(409, "this account is not active yet");
    if (mode && a.mode !== mode) throw new ServiceError(409, "this account runs on its owner's machine: use the CLI there");
    return a;
  }

  /** A link URL must be https to a public address (the service would otherwise fetch internal hosts). */
  private async checkLinkUrl(raw: string): Promise<string> {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new ServiceError(400, "not a URL");
    }
    if (u.username || u.password || u.search || u.hash) throw new ServiceError(400, "the URL must be a plain https:// base address");
    if (!this.allowLocal) {
      if (u.protocol !== "https:") throw new ServiceError(400, "the URL must be https://");
      const addrs = isIP(u.hostname) ? [{ address: u.hostname }] : await lookup(u.hostname, { all: true }).catch(() => []);
      if (!addrs.length) throw new ServiceError(400, `${u.hostname} does not resolve`);
      if (addrs.some((x) => privateIp(x.address))) throw new ServiceError(400, "the URL must point at a public address");
    } else if (u.protocol !== "https:" && u.protocol !== "http:") throw new ServiceError(400, "the URL must be http(s)://");
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "").replace(/\/api\/view$/, "")}`;
  }

  private async fetchView(base: string, token: string): Promise<Record<string, unknown>> {
    const r = await fetch(`${base}/api/view`, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const len = Number(r.headers.get("content-length") ?? 0);
    if (len > 32 * 1024 * 1024) throw new Error("the view is too large");
    const text = await r.text();
    if (text.length > 32 * 1024 * 1024) throw new Error("the view is too large");
    const v = JSON.parse(text) as Record<string, unknown>;
    if (typeof v !== "object" || v === null || v.v !== 1) throw new Error("not a Tyrell view document");
    return v;
  }
}

function privateIp(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === "::1" || s === "::" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe80") || s.startsWith("64:ff9b") || s.startsWith("2002:") || s.startsWith("2001:0:") || s.startsWith("ff");
}

