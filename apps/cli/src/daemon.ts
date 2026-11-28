import type { Server } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { erc20Abi, formatEther, formatUnits, parseEther, type Address } from "viem";
import type { Id16 } from "@tyrell/core";
import { call, serve, type Request } from "@tyrell/ipc";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { networks } from "@tyrell/chain";
import { Control, FileNonceStore, Payments, Quarantine, RequestGuard, ServedLedger, Unauthorized, viewDocument, type BuiltProjection, type SeedSpec, type SignedPayRequest, type SignerStatus } from "@tyrell/control";
import { Lane, type RequestAuth } from "@tyrell/core";
import type { SeedSpecMsg } from "@tyrell/ipc";
import { ProjectionDb } from "@tyrell/storage";
import { account, assertPrivate, blobStore, checkKeyIsolation, clients, dataKey, deployment, paths, readConfig } from "./config.js";

export interface Daemon {
  control: Control;
  server: Server;
  stop: () => Promise<void>;
}

/**
 * The local view API's bearer token: TYRELL_API_TOKEN, else TYRELL_HOME/api-token (created 0600 on
 * first start). The web app's server sends it as `Authorization: Bearer <token>`.
 */
export function apiToken(): string {
  if (process.env.TYRELL_API_TOKEN) return process.env.TYRELL_API_TOKEN;
  const file = paths().apiToken;
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
  assertPrivate(file, "API token file");
  return readFileSync(file, "utf8").trim();
}

function summary(p: BuiltProjection) {
  const counts: Record<string, number> = {};
  let quarantined = 0;
  for (const m of p.projection.values()) {
    counts[m.cls] = (counts[m.cls] ?? 0) + 1;
    if (m.quarantined) quarantined++;
  }
  return { head: p.head.toString(), digest: p.digest, memories: p.projection.size, classes: counts, quarantined };
}

/**
 * `tyrell control start`: the control process. Holds the control, submitter and data keys only,
 * listens on a Unix socket for lane processes, and refreshes the projection on a timer.
 */
export async function startDaemon(o: { refreshMs?: number; reconcileMs?: number; log?: (s: string) => void } = {}): Promise<Daemon> {
  const log = o.log ?? ((s: string) => console.error(s));
  const foreign = checkKeyIsolation("control");
  if (foreign.length)
    log(
      process.env.TYRELL_INSECURE_SHARED_KEYS === "1"
        ? `warning: control can open ${foreign.length} key(s) of other roles; allowed only because TYRELL_INSECURE_SHARED_KEYS=1 (single-server layout)`
        : `warning: control can open ${foreign.length} key(s) of other roles (allowed on a local chain only); run each process as its own OS user with its own passphrase`,
    );
  const c = readConfig();
  const d = deployment(c);
  const cs = clients(c);
  const submitter = account("control", "submitter");
  const db = new ProjectionDb(paths().db);
  const dk = await dataKey("control");
  const store = blobStore(c);
  const control = new Control({ deployment: d, clients: cs, submitter, rpc: c.rpcs[0]!, dataKey: dk, store, db });
  const first = await control.start();
  const addresses = JSON.parse(readFileSync(paths().addresses, "utf8")) as Record<string, Address>;
  const payments = new Payments({
    control,
    clients: cs,
    controlKey: account("control", "control"),
    signerAddress: addresses.signer!,
    signer: (r: SignedPayRequest) => call(paths().signerSocket, r) as Promise<{ txHash: `0x${string}`; nonce?: number }>,
    signerStatus: (decisionId) => call(paths().signerSocket, { type: "status", decisionId }, 15_000) as Promise<SignerStatus>,
  });
  const quarantine = new Quarantine({ control, clients: cs, controlKey: account("control", "control"), submitter, rpc: c.rpcs[0]!, store, dataKey: dk });
  const seedSpec = (m: SeedSpecMsg): SeedSpec =>
    m.type === "signer-window"
      ? { type: "signer-window", signer: m.signer as Address, fromBlock: BigInt(m.fromBlock), toBlock: BigInt(m.toBlock) }
      : m.type === "source"
        ? { type: "source", ref: m.ref as Address }
        : m.type === "memory"
          ? { type: "memory", id: m.id as `0x${string}` }
          : { type: "turn", turn: m.turn as `0x${string}` };
  log(`control: ${first.projection.size} memories at block ${first.head}, digest ${first.digest}`);

  const [decimals, symbol] = await Promise.all([
    cs[0]!.readContract({ address: d.token, abi: erc20Abi, functionName: "decimals" }),
    cs[0]!.readContract({ address: d.token, abi: erc20Abi, functionName: "symbol" }),
  ]);
  const view = (p: BuiltProjection) =>
    viewDocument(p, {
      network: c.network,
      chainId: c.chainId,
      contracts: { laneRegistry: d.laneRegistry, memoryAnchor: d.memoryAnchor, tyrellLedger: d.tyrellLedger, guardedVault: d.guardedVault, token: d.token },
      ...(c.network !== "local" ? { explorer: networks[c.network].explorer } : {}),
      token: { address: d.token, decimals, symbol },
      incidents: db.incidents(),
    });

  const guard = new RequestGuard(d, cs[0]!, Date.now, new FileNonceStore(paths().ipcNonces));
  const served = new ServedLedger();
  const signedBy = (req: Request, lanes: Lane[]) => guard.check(req as unknown as Record<string, unknown> & { auth?: RequestAuth }, lanes);
  // A digest is a full-history read on two endpoints: one at a time, at most one every 5 s (L6).
  let digestBusy = false;
  let digestAt = 0;
  const DIGEST_EVERY_MS = Number(process.env.TYRELL_DIGEST_MIN_MS ?? 5_000);

  const handler = async (req: Request): Promise<unknown> => {
    switch (req.type) {
      case "submit":
        return control.submit(req.blob);
      case "submitBatch":
        return control.submitBatch(req.blobs);
      case "refresh":
        return summary(await control.refresh());
      case "status": {
        const p = control.projection ?? (await control.refresh());
        const [bal, vault] = await Promise.all([
          cs[0]!.getBalance({ address: submitter.address }),
          cs[0]!.readContract({ address: d.token, abi: erc20Abi, functionName: "balanceOf", args: [d.guardedVault] }),
        ]);
        // Warn before the submitter cannot pay for anchors: below TYRELL_LOW_GAS QIEV3 (default 0.05).
        const lowGas = bal < parseEther(process.env.TYRELL_LOW_GAS ?? "0.05");
        return {
          ...summary(p),
          vault: { address: d.guardedVault, balance: formatUnits(vault, decimals), symbol },
          incidents: db.incidents().length,
          ...(lowGas ? { warnings: [`the submitter ${submitter.address} has ${formatEther(bal)} QIEV3 left for gas: top it up`] } : {}),
          network: c.network,
          chainId: c.chainId,
          contracts: { laneRegistry: d.laneRegistry, memoryAnchor: d.memoryAnchor, tyrellLedger: d.tyrellLedger, guardedVault: d.guardedVault, token: d.token },
          laneKeys: Object.fromEntries([...p.keys.activeKeys()].map(([lane, key]) => [lane, key])),
          submitter: { address: submitter.address, balance: formatEther(bal) },
          activeSeeds: [...new Set([...p.projection.values()].flatMap((m) => m.seeds))].sort((a, b) => a - b),
        };
      }
      case "recall": {
        // Steward's own key asks, for its turn; every row returned is what the model is shown (L5).
        await signedBy(req, [Lane.Agent]);
        await control.refresh(); // recall must see the latest anchors and the latest quarantine
        const rows = db.search(req.query, req.limit ?? 8);
        served.add(req.turn, rows.map((r) => r.id));
        return rows;
      }
      case "propose": {
        // Only Steward's own key may propose, and the decision cites everything served to the turn.
        await signedBy(req, [Lane.Agent]);
        const readSet = served.complete(req.turn, req.readSet) as `0x${string}`[];
        return payments.decide(req.proposal, readSet, req.turn as `0x${string}`);
      }
      case "incident":
        await signedBy(req, [Lane.Wallet]);
        db.addIncident(String(req.incident.memoryId), req.incident);
        log(`incident: score ${String(req.incident.score)} source ${String(req.incident.source)} (${String((req.incident.rules as string[] | undefined)?.join(", "))})`);
        return { recorded: true };
      case "incidents":
        await signedBy(req, [Lane.User]); // incident summaries quote hostile text (M2)
        return db.incidents();
      case "quarantine": {
        const spec = seedSpec(req.seed);
        if (req.preview) {
          const pv = await quarantine.preview(spec);
          return { memories: pv.memories, decisions: pv.decisions, vaultTxs: pv.vaultTxs, payeesSuspended: pv.payeesSuspended, radius: pv.radius };
        }
        // The user may seed anything; the sentinel (wallet lane) only its automatic source seeds (S-6).
        const { lane } = await signedBy(req, req.seed.type === "source" ? [Lane.User, Lane.Wallet] : [Lane.User]);
        if (lane === Lane.Wallet) {
          // M3: a wallet-lane seed names an address the sentinel saw (a token or a sender), never a payee,
          // the vault or the deployment's token, and it never suspends a payee: only the user does that.
          const ref = req.seed.type === "source" ? req.seed.ref.toLowerCase() : "";
          if (!/^0x[0-9a-f]{40}$/.test(ref)) throw new Unauthorized("the wallet key may only seed an address");
          const p = control.projection ?? (await control.refresh());
          const protectedAddrs = new Set([d.guardedVault, d.token, d.tyrellLedger, d.memoryAnchor, d.laneRegistry, ...p.snapshot.ledger.payees.map((x) => x.addr)].map((x) => x.toLowerCase()));
          if (protectedAddrs.has(ref)) throw new Unauthorized("the wallet key may not quarantine a payee, the vault, the token or a Tyrell contract");
          const existing = await quarantine.covering(spec);
          if (existing !== undefined) return { seedId: existing, skipped: "an active quarantine already covers this source" };
          return quarantine.seed(spec, req.reason, req.evidence ?? {}, { suspendPayees: false });
        }
        return quarantine.seed(spec, req.reason, req.evidence ?? {});
      }
      case "blast":
        return quarantine.blast(req.seedId);
      case "view":
        await signedBy(req, [Lane.User]); // the whole document, decrypted bodies included (M2)
        return view(await control.refresh());
      case "ledger":
        return control.relayLedger(req.action, req.message, req.signature as `0x${string}`);
      case "show": {
        const p = control.projection ?? (await control.refresh());
        const m = p.projection.get(req.id as Id16);
        if (!m) throw new Error(`unknown memory ${req.id}`);
        const visible = m.cls !== "unverified" && !m.quarantined;
        if (!visible && !req.forensic) return { id: m.id, cls: m.cls, quarantined: m.quarantined, note: "excluded; use --forensic to see it" };
        if (!visible) await signedBy(req, [Lane.User]); // excluded bodies: the user only (M2)
        const r = p.results.find((x) => x.id === m.id);
        return {
          id: m.id,
          lane: m.lane,
          kind: m.kind,
          cls: m.cls,
          clsReason: m.clsReason,
          quarantined: m.quarantined,
          seeds: m.seeds,
          parents: m.parents,
          signer: m.signer,
          anchor: m.anchorPos ? { block: m.anchorPos.block.toString(), logIndex: m.anchorPos.logIndex, cid: r?.anchor?.cid } : undefined,
          verification: r?.status === "verified" ? "verified" : (r as { reason?: string })?.reason,
          src: m.header?.src,
          body: m.body,
        };
      }
      case "digest": {
        await signedBy(req, [Lane.User]);
        if (digestBusy || Date.now() - digestAt < DIGEST_EVERY_MS) throw new Error("a digest was computed moments ago; try again shortly");
        digestBusy = true;
        try {
          const p = await control.projectionAt(BigInt(req.head)); // never rewinds the live state (B-9)
          return { head: p.head.toString(), digest: p.digest, document: p.document };
        } finally {
          digestBusy = false;
          digestAt = Date.now();
        }
      }
    }
  };

  // 0600 by default. With one OS user per process (NFR-02), TYRELL_SOCKET_MODE=660 and a shared group
  // let lane users connect; requests that make control act are signed by lane keys either way (S-6).
  const mode = process.env.TYRELL_SOCKET_MODE ? parseInt(process.env.TYRELL_SOCKET_MODE, 8) : 0o600;
  if (!Number.isInteger(mode) || mode & 0o007) throw new Error("TYRELL_SOCKET_MODE must be an octal mode with no permissions for others, e.g. 660");
  const server = await serve(paths().socket, handler, undefined, mode);

  // Read-only HTTP API for the web view, on 127.0.0.1 only. GET /api/view; nothing writes. It serves
  // decrypted memories, so it requires a bearer token (S-12) and a loopback Host header, which stops a
  // DNS-rebinding page in the browser from reading it.
  const apiPort = Number(process.env.TYRELL_API_PORT ?? 7878);
  let http: HttpServer | undefined;
  if (apiPort > 0) {
    const token = apiToken();
    const want = Buffer.from(`Bearer ${token}`);
    // A tunnel in front of the API (for a hosted console) may keep its own Host name: list it in
    // TYRELL_API_HOSTS (comma-separated, exact names). The socket still listens on 127.0.0.1 only.
    const extraHosts = new Set((process.env.TYRELL_API_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));
    http = createHttpServer((req, res) => {
      const host = (req.headers.host ?? "").toLowerCase();
      // liveness for a host's health check: no data, so no Host or token check
      if (req.method === "GET" && req.url === "/healthz") return void res.writeHead(control.projection ? 200 : 503, { "content-type": "text/plain" }).end(control.projection ? "ok" : "starting");
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host) && !extraHosts.has(host.replace(/:\d+$/, ""))) return void res.writeHead(421).end();
      const got = Buffer.from(String(req.headers.authorization ?? ""));
      if (got.length !== want.length || !timingSafeEqual(got, want)) return void res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      if (req.method !== "GET" || req.url !== "/api/view") return void res.writeHead(404).end();
      const p = control.projection;
      if (!p) return void res.writeHead(503).end();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(view(p)));
    });
    // 127.0.0.1 by default. TYRELL_API_LISTEN=0.0.0.0 serves it on every interface, for a server whose
    // platform routes a public domain to it (the token and the Host allowlist still apply).
    const listen = process.env.TYRELL_API_LISTEN ?? "127.0.0.1";
    await new Promise<void>((r) => http!.listen(apiPort, listen, () => r()));
    log(`control: read-only web API on http://${listen}:${apiPort}/api/view (Authorization: Bearer <${paths().apiToken}>)`);
  }
  const timer = setInterval(() => void control.refresh().catch((e: Error) => log(`refresh failed: ${e.message}`)), o.refreshMs ?? 15_000);
  // H1: payments whose outcome is unknown are settled from the chain and the signer's journal.
  const reconciler = setInterval(
    () =>
      void payments
        .reconcile()
        .then((done) => done.forEach((x) => log(`payment ${x.decisionId}: settled ${x.outcome}`)))
        .catch((e: Error) => log(`reconcile failed: ${e.message}`)),
    o.reconcileMs ?? 30_000,
  );
  log(`control: listening on ${paths().socket}`);
  return {
    control,
    server,
    stop: async () => {
      clearInterval(timer);
      clearInterval(reconciler);
      http?.close();
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
    },
  };
}

