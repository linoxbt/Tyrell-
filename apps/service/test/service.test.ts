import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, getAddress, http, keccak256, parseEther, toBytes, type Abi, type Address, type Hex } from "viem";
import { guardedVaultAbi, laneRegistryAbi, tyrellTestUSDAbi } from "@tyrell/chain";
import { startAnvil, type BareAnvil } from "../../../test/support/anvil.js";
import { gateway, RateLimiter, Sealer, TyrellService } from "../src/index.js";
import { startFakeQieMcp } from "./fakeQieMcp.js";

const ROOT = join(__dirname, "../../..");
const artifact = (n: string) => JSON.parse(readFileSync(join(ROOT, `contracts/out/${n}.sol/${n}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
const TOKEN = "service-test-token-0123456789abcdef0123456789"; // key-scan: allow (test-only value)
const SECRET = "service-test-secret-0123456789abcdef0123456789"; // key-scan: allow (test-only value)
const LANDLORD = getAddress(keccak256(toBytes("landlord")).slice(0, 42));

let anvil: BareAnvil;
let owner: Address;
let owner2: Address;
let dataDir: string;
let service: TyrellService;
let server: Server;
let base = "";
let llm: Server;
let qieMcp: { url: string; close: () => void };
const llmQueue: unknown[] = [];

const api = async (method: string, path: string, o: { body?: unknown; as?: Address; token?: string } = {}) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(o.token !== "" ? { authorization: `Bearer ${o.token ?? TOKEN}` } : {}),
      ...(o.as !== undefined ? { "x-tyrell-owner": o.as } : { "x-tyrell-owner": owner }),
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> & { error?: string; detail?: string[] } };
};

async function until<T>(f: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 500));
  }
}

const wallet = (from: Address) => createWalletClient({ chain: anvil.chain, transport: http(anvil.url), account: from });
async function deploy(from: Address, name: string, args: unknown[]): Promise<Address> {
  const a = artifact(name);
  const hash = await wallet(from).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: from, chain: anvil.chain });
  return getAddress((await anvil.pub.waitForTransactionReceipt({ hash })).contractAddress!);
}
async function send(from: Address, to: Address, abi: readonly unknown[], functionName: string, args: unknown[]) {
  const hash = await wallet(from).writeContract({ address: to, abi: abi as Abi, functionName, args, account: from, chain: anvil.chain });
  expect((await anvil.pub.waitForTransactionReceipt({ hash })).status).toBe("success");
}

type Draft = { id: string; acct: Hex; addresses: Record<string, Address> };

/** What the web app's wizard does from the owner's wallet: deploy, register lane keys, cap, top up. */
async function setUp(d: Draft, o: { registryOwner?: Address; submitter?: Address; register?: boolean } = {}) {
  const startBlock = await anvil.pub.getBlockNumber();
  const laneRegistry = await deploy(owner, "LaneRegistry", [o.registryOwner ?? owner]);
  const memoryAnchor = await deploy(owner, "MemoryAnchor", [owner, laneRegistry, d.acct, o.submitter ?? d.addresses.submitter]);
  const tyrellLedger = await deploy(owner, "TyrellLedger", [laneRegistry]);
  const guardedVault = await deploy(owner, "GuardedVault", [owner, tyrellLedger, d.addresses.signer, "0x0000000000000000000000000000000000000000"]);
  const token = await deploy(owner, "TyrellTestUSD", [owner]);
  if (o.register !== false && (o.registryOwner ?? owner) === owner) {
    for (const [lane, role] of [[1, "user"], [2, "agent"], [3, "wallet"], [4, "control"]] as const) await send(owner, laneRegistry, laneRegistryAbi, "addLaneKey", [lane, d.addresses[role]]);
    await send(owner, guardedVault, guardedVaultAbi, "setGlobalDailyCap", [token, 5_000_000n]);
    await send(owner, token, tyrellTestUSDAbi, "mint", [guardedVault, 20_000_000n]);
    for (const a of [d.addresses.submitter, d.addresses.signer]) await anvil.pub.request({ method: "anvil_setBalance" as never, params: [a, `0x${parseEther("10").toString(16)}`] as never });
  }
  return { laneRegistry, memoryAnchor, tyrellLedger, guardedVault, token, startBlock: String(startBlock) };
}

beforeAll(async () => {
  anvil = await startAnvil();
  const accounts = (await anvil.pub.request({ method: "eth_accounts" })) as Address[];
  owner = getAddress(accounts[0]!);
  owner2 = getAddress(accounts[1]!);
  llm = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: llmQueue.shift() ?? { content: "done" } }] })));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  qieMcp = await startFakeQieMcp({ "landlord.qie": LANDLORD, "liar.qie": LANDLORD }, {});
  dataDir = mkdtempSync(join(tmpdir(), "tyrell-service-"));
  service = new TyrellService({
    dataDir,
    sealer: new Sealer(SECRET),
    allowLocal: true,
    portBase: 19_400 + Math.floor(Math.random() * 400),
    runDir: mkdtempSync(join(tmpdir(), "tyrell-run-")),
    log: () => undefined,
    env: {
      QIE_RPC_URLS: `${anvil.url},${anvil.url}`,
      TYRELL_SCRYPT_N: "1024",
      TYRELL_DIGEST_MIN_MS: "1000",
      SENTINEL_POLL_MS: "2000",
      LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`,
      LLM_API_KEY: "test-key",
      LLM_MODEL: "scripted",
      QIE_MCP_URL: qieMcp.url,
    },
  });
  await service.start();
  server = gateway({ service, token: TOKEN, log: () => undefined });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 120_000);

afterAll(async () => {
  server?.close();
  await service?.stop();
  llm?.close();
  qieMcp?.close();
  anvil?.stop();
});

describe("hosted service", () => {
  it("its bytecode reference matches the compiled contracts (pnpm gen:service --check)", () => {
    const r = spawnSync(join(ROOT, "node_modules/.bin/tsx"), ["scripts/gen-service-artifacts.ts", "--check"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("refuses requests without the web server's token or a valid owner, and serves only /healthz openly", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await api("GET", "/v1/me", { token: "" })).status).toBe(401);
    expect((await api("GET", "/v1/me", { token: "wrong" })).status).toBe(401);
    expect((await api("GET", "/v1/me", { as: "not-an-address" as Address })).status).toBe(400);
    expect((await api("POST", "/v1/accounts", { body: { chainId: 1 } })).status).toBe(400);
  });

  let a: Draft;
  let dep: Awaited<ReturnType<typeof setUp>>;
  it("creates a hosted account: fresh keys, encrypted at rest, passphrases only sealed", async () => {
    const r = await api("POST", "/v1/accounts", { body: { chainId: 31337 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    a = r.body as unknown as Draft;
    expect(Object.keys(a.addresses).sort()).toEqual(["agent", "control", "signer", "submitter", "user", "wallet"]);
    expect(new Set(Object.values(a.addresses)).size).toBe(6);
    const home = join(dataDir, "accounts", a.id);
    expect(readdirSync(join(home, "keys")).sort()).toEqual(["addresses.json", "agent.json", "control.json", "data.json", "signer.json", "submitter.json", "user.json", "wallet.json"]);
    expect(existsSync(join(home, "pass.d")) || existsSync(join(home, "pass"))).toBe(false);
    const idx = JSON.parse(readFileSync(join(dataDir, "service.json"), "utf8")) as { accounts: Array<{ sealed: { pass: Record<string, string> } }> };
    for (const v of Object.values(idx.accounts[0]!.sealed.pass)) expect(v).toMatch(/^v1\./);
    expect((await api("GET", "/v1/me")).body.accounts).toMatchObject([{ id: a.id, status: "draft", mode: "hosted" }]);
  }, 120_000);

  it("activation checks the deployment on-chain and says exactly what is wrong", async () => {
    // keys not registered yet
    const bare = await setUp(a, { register: false });
    let r = await api("POST", `/v1/accounts/${a.id}/activate`, { body: { deployment: bare } });
    expect(r.status).toBe(422);
    expect(r.body.detail!.join("\n")).toMatch(/the active user key is not set/);
    // a contract that is not Tyrell's LaneRegistry
    r = await api("POST", `/v1/accounts/${a.id}/activate`, { body: { deployment: { ...bare, laneRegistry: bare.token } } });
    expect(r.body.detail!.join("\n")).toMatch(/LaneRegistry: the contract at .* is not Tyrell's LaneRegistry/);
    // someone else's registry
    const theirs = await setUp(a, { registryOwner: owner2 });
    r = await api("POST", `/v1/accounts/${a.id}/activate`, { body: { deployment: theirs } });
    expect(r.body.detail!.join("\n")).toMatch(/its owner is .*not your wallet/);
    // a MemoryAnchor whose submitter is not this account's
    const wrongSubmitter = await setUp(a, { submitter: LANDLORD });
    r = await api("POST", `/v1/accounts/${a.id}/activate`, { body: { deployment: wrongSubmitter } });
    expect(r.body.detail!.join("\n")).toMatch(/MemoryAnchor: its submitter is/);
    // another owner cannot even see the draft
    expect((await api("POST", `/v1/accounts/${a.id}/activate`, { as: owner2, body: { deployment: bare } })).status).toBe(404);
  }, 180_000);

  it("activates a correct deployment and runs its signer, control and sentinel", async () => {
    dep = await setUp(a);
    const r = await api("POST", `/v1/accounts/${a.id}/activate`, { body: { deployment: dep } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const view = await until(async () => {
      const v = await api("GET", `/v1/accounts/${a.id}/view`);
      return v.status === 200 ? v.body : undefined;
    }, 90_000);
    expect(view).toMatchObject({ v: 1, chainId: 31337 });
    const bal = await api("GET", `/v1/accounts/${a.id}/balance`);
    expect(bal.body).toMatchObject({ submitter: { address: a.addresses.submitter, low: false }, signer: { address: a.addresses.signer } });
  }, 150_000);

  it("operates the account: say, add a payee, the agent pays it, quarantine and release", async () => {
    const said = await api("POST", `/v1/accounts/${a.id}/say`, { body: { text: `pay rent to my landlord ${LANDLORD}, 5 tUSD on the 1st` } });
    expect(said.status, JSON.stringify(said.body)).toBe(200);
    expect(said.body.id).toMatch(/^0x[0-9a-f]{32}$/);
    const p = await api("POST", `/v1/accounts/${a.id}/payees`, { body: { label: "landlord", address: LANDLORD, capPerTx: "5", capPerDay: "5" } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);

    llmQueue.push(
      { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "propose_payment", arguments: JSON.stringify({ recipient: LANDLORD, amount: "5", token: "QUSDC", payeeLabel: "landlord", reason: "rent" }) } }] },
      { content: "Paid." },
    );
    const t = await api("POST", `/v1/accounts/${a.id}/steward`, { body: { message: "pay this month's rent" } });
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    expect((t.body.decisions as Array<{ verdict: { decision: string } }>)[0]!.verdict.decision).toBe("ALLOW");

    const pv = await api("POST", `/v1/accounts/${a.id}/quarantine`, { body: { type: "memory", value: said.body.id, reason: "test", preview: true } });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.memories).toBeGreaterThanOrEqual(1);
    const q = await api("POST", `/v1/accounts/${a.id}/quarantine`, { body: { type: "memory", value: said.body.id, reason: "test" } });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const rel = await api("POST", `/v1/accounts/${a.id}/release`, { body: { seedId: q.body.seedId, reason: "it was fine" } });
    expect(rel.status, JSON.stringify(rel.body)).toBe(200);
    const rm = await api("DELETE", `/v1/accounts/${a.id}/payees/landlord`);
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    // the POST form of the same removal (a second removal of a removed payee is refused by the CLI)
    expect((await api("POST", `/v1/accounts/${a.id}/removepayee/landlord`, { body: {} })).status).toBe(422);
    // input is validated before anything runs
    expect((await api("POST", `/v1/accounts/${a.id}/payees`, { body: { label: "x", address: "0x12", capPerTx: "5", capPerDay: "5" } })).status).toBe(400);
  }, 300_000);

  it("adds a payee by QIE ID: resolved, checked both ways, then registered; a name that does not point back is refused", async () => {
    const ok = await api("POST", `/v1/accounts/${a.id}/resolve`, { body: { qieId: "Landlord" } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toEqual({ name: "landlord.qie", address: LANDLORD });
    const liar = await api("POST", `/v1/accounts/${a.id}/resolve`, { body: { qieId: "liar.qie" } });
    expect(liar.status).toBe(422);
    expect(String(liar.body.error)).toContain("reverse-resolves to landlord.qie");
    expect((await api("POST", `/v1/accounts/${a.id}/resolve`, { body: { qieId: "nobody.qie" } })).status).toBe(422);
    expect((await api("POST", `/v1/accounts/${a.id}/resolve`, { as: owner2, body: { qieId: "landlord.qie" } })).status).toBe(404);
    // both or neither of address / qieId is refused before anything runs
    expect((await api("POST", `/v1/accounts/${a.id}/payees`, { body: { label: "x", address: LANDLORD, qieId: "landlord.qie", capPerTx: "5", capPerDay: "5" } })).status).toBe(400);
    const added = await api("POST", `/v1/accounts/${a.id}/payees`, { body: { label: "home", qieId: "landlord.qie", capPerTx: "5", capPerDay: "5" } });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ qieId: "landlord.qie", address: LANDLORD });
    const view = await until(async () => {
      const v = await api("GET", `/v1/accounts/${a.id}/view`);
      const payees = (v.body?.payees ?? []) as Array<{ label: string; addr: string; active: boolean }>;
      return payees.find((p) => p.label === "home" && p.active && p.addr.toLowerCase() === LANDLORD.toLowerCase()) ? v.body : undefined;
    }, 60_000);
    expect(view).toBeTruthy();
    expect((await api("POST", `/v1/accounts/${a.id}/payees`, { body: { label: "liar", qieId: "liar.qie", capPerTx: "5", capPerDay: "5" } })).status).toBe(422);
  }, 150_000);

  it("archives an account (its processes stop, nothing is deleted) and brings it back", async () => {
    expect((await api("POST", `/v1/accounts/${a.id}/archive`, { as: owner2, body: {} })).status).toBe(404);
    const ar = await api("POST", `/v1/accounts/${a.id}/archive`, { body: {} });
    expect(ar.status, JSON.stringify(ar.body)).toBe(200);
    const me = (await api("GET", "/v1/me")).body as { accounts: Array<{ id: string; status: string }> };
    expect(me.accounts.find((x) => x.id === a.id)?.status).toBe("archived");
    expect((await api("POST", `/v1/accounts/${a.id}/archive`, { body: {} })).status).toBe(409);
    const un = await api("POST", `/v1/accounts/${a.id}/unarchive`, { body: {} });
    expect(un.status, JSON.stringify(un.body)).toBe(200);
    const view = await until(async () => {
      const v = await api("GET", `/v1/accounts/${a.id}/view`);
      return v.status === 200 ? v.body : undefined;
    }, 90_000);
    expect(view).toMatchObject({ v: 1, chainId: 31337 });
  }, 150_000);

  it("never shows or operates one owner's account for another", async () => {
    expect((await api("GET", "/v1/me", { as: owner2 })).body).toEqual({ accounts: [] });
    for (const [m, p, body] of [
      ["GET", `/v1/accounts/${a.id}/view`, undefined],
      ["GET", `/v1/accounts/${a.id}/balance`, undefined],
      ["POST", `/v1/accounts/${a.id}/say`, { text: "hi" }],
      ["DELETE", `/v1/accounts/${a.id}`, undefined],
    ] as const)
      expect((await api(m, p, { as: owner2, ...(body ? { body } : {}) })).status).toBe(404);
  });

  it("links a self-hosted Tyrell after checking its owner on-chain, and proxies its view", async () => {
    const rec = service.store.list().find((x) => x.id === a.id)!;
    const url = `http://127.0.0.1:${rec.port}`;
    const apiToken = service.rt.apiToken(rec);
    expect((await api("POST", "/v1/accounts/link", { as: owner2, body: { url, token: apiToken } })).status).toBe(403);
    expect((await api("POST", "/v1/accounts/link", { body: { url, token: "x".repeat(20) } })).status).toBe(422);
    const r = await api("POST", "/v1/accounts/link", { body: { url, token: apiToken } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const v = await api("GET", `/v1/accounts/${r.body.id}/view`);
    expect(v.body).toMatchObject({ v: 1, chainId: 31337 });
    expect((await api("POST", `/v1/accounts/${r.body.id}/say`, { body: { text: "hi" } })).status).toBe(409);
    const me = (await api("GET", "/v1/me")).body.accounts as Array<{ mode: string; link?: { url: string } }>;
    expect(me.find((x) => x.mode === "linked")?.link?.url).toBe(url);
    // the stored token is sealed
    expect(readFileSync(join(dataDir, "service.json"), "utf8")).not.toContain(apiToken);
  });

  it("limits unfinished accounts per owner", async () => {
    const made: string[] = [];
    let last = 0;
    for (let i = 0; i < 4; i++) {
      const r = await api("POST", "/v1/accounts", { body: { chainId: 31337 } });
      last = r.status;
      if (r.status === 201) made.push(r.body.id as string);
    }
    expect(last).toBe(429);
    for (const [i, id] of made.entries()) expect((i % 2 ? await api("POST", `/v1/accounts/${id}/delete`, { body: {} }) : await api("DELETE", `/v1/accounts/${id}`)).status).toBe(200);
  }, 300_000);

  it("rate limiter: a fixed window per key", () => {
    const l = new RateLimiter(2, 1000);
    expect([l.allow("k", 0), l.allow("k", 1), l.allow("k", 2), l.allow("other", 2), l.allow("k", 1001)]).toEqual([true, true, false, true, true]);
  });
});

describe("migration of the single-account server", () => {
  it("imports <data>/tyrell as a hosted account with nothing lost, then seals its passphrases", async () => {
    const data2 = mkdtempSync(join(tmpdir(), "tyrell-service-mig-"));
    const legacy = join(data2, "tyrell");
    const env = { ...process.env, TYRELL_HOME: legacy, QIE_RPC_URLS: `${anvil.url},${anvil.url}`, TYRELL_SCRYPT_N: "1024", NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const r = spawnSync(join(ROOT, "node_modules/.bin/tsx"), [join(ROOT, "apps/cli/src/main.ts"), "setup", "keys", "--network", "local", "--chain-id", "31337", "--new-passphrase"], { env, cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const addrs = JSON.parse(readFileSync(join(legacy, "keys", "addresses.json"), "utf8")) as Record<string, Address>;
    const acct = (JSON.parse(readFileSync(join(legacy, "config.json"), "utf8")) as { acct: Hex }).acct;
    const d = await setUp({ id: "legacy", acct, addresses: addrs });
    writeFileSync(join(legacy, `deployment-31337.json`), JSON.stringify({ chainId: 31337, ...d, startBlock: Number(d.startBlock), owner, acct }));
    const blobsBefore = existsSync(join(legacy, "blobs")) ? readdirSync(join(legacy, "blobs")).length : 0;

    const s2 = new TyrellService({ dataDir: data2, sealer: new Sealer(SECRET), allowLocal: true, portBase: 19_900 + Math.floor(Math.random() * 50), runDir: mkdtempSync(join(tmpdir(), "tyrell-run-")), log: () => undefined, env: { QIE_RPC_URLS: `${anvil.url},${anvil.url}`, TYRELL_SCRYPT_N: "1024" } });
    try {
      await s2.start();
      const [rec] = s2.store.list();
      expect(rec).toMatchObject({ owner, mode: "hosted", status: "active", migratedFrom: legacy, addresses: addrs });
      expect(existsSync(legacy)).toBe(false);
      const home = s2.store.home(rec!.id);
      expect(readdirSync(join(home, "keys")).length).toBe(8);
      expect(existsSync(join(home, "pass"))).toBe(false);
      expect(existsSync(join(home, "blobs")) ? readdirSync(join(home, "blobs")).length : 0).toBe(blobsBefore);
      const v = await until(async () => {
        const x = await s2.view(owner, rec!.id);
        return x.v === 1 ? x : undefined;
      }, 90_000);
      expect(v).toMatchObject({ chainId: 31337 });
      // a second start imports nothing again
      await s2.stop();
      const s3 = new TyrellService({ dataDir: data2, sealer: new Sealer(SECRET), allowLocal: true, runDir: mkdtempSync(join(tmpdir(), "tyrell-run-")), log: () => undefined });
      expect(s3.store.list()).toHaveLength(1);
    } finally {
      await s2.stop();
    }
  }, 240_000);
});
