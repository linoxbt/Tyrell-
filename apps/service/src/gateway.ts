import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAddress, type Address } from "viem";
import { z } from "zod";
import { sameSecret } from "./crypto.js";
import { ServiceError, type TyrellService } from "./service.js";
import { checksum } from "./verify.js";

/** A fixed-window counter per key: at most `max` hits per `windowMs`. */
export class RateLimiter {
  private readonly hits = new Map<string, { n: number; until: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}
  allow(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || h.until <= now) {
      if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.until <= now) this.hits.delete(k);
      this.hits.set(key, { n: 1, until: now + this.windowMs });
      return true;
    }
    h.n++;
    return h.n <= this.max;
  }
}

const hex40 = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an 0x address");
const qieName = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,62}(\.qie)?$/, "a QIE ID like name.qie");
const amount = z.string().regex(/^\d{1,12}(\.\d{1,18})?$/, "a token amount like 5 or 2.5");
const schemas = {
  create: z.object({ chainId: z.number().int().positive() }).strict(),
  activate: z
    .object({
      deployment: z
        .object({ laneRegistry: hex40, memoryAnchor: hex40, tyrellLedger: hex40, guardedVault: hex40, token: hex40, startBlock: z.union([z.string().regex(/^\d{1,12}$/), z.number().int().nonnegative()]) })
        .strict(),
    })
    .strict(),
  link: z.object({ url: z.string().max(500), token: z.string().min(16).max(200) }).strict(),
  say: z.object({ text: z.string().trim().min(1).max(2000) }).strict(),
  // a payee by address, or by QIE ID (resolved and checked both ways before anything is signed)
  payee: z
    .object({ label: z.string().regex(/^[a-z0-9][a-z0-9 _-]{0,31}$/i, "a short name"), address: hex40.optional(), qieId: qieName.optional(), capPerTx: amount, capPerDay: amount })
    .strict()
    .refine((p) => Boolean(p.address) !== Boolean(p.qieId), "give an address or a QIE ID, not both"),
  resolve: z.object({ qieId: qieName }).strict(),
  steward: z.object({ message: z.string().trim().min(1).max(2000) }).strict(),
  quarantine: z
    .object({
      type: z.enum(["source", "memory", "turn", "signer-window"]),
      value: z.string().regex(/^0x[0-9a-fA-F]{32,64}$|^0x[0-9a-fA-F]{40}:\d{1,12}-\d{1,12}$/, "an address, hash, id or address:from-to"),
      reason: z.string().trim().min(1).max(500),
      preview: z.boolean().optional(),
    })
    .strict(),
  release: z.object({ seedId: z.number().int().nonnegative(), reason: z.string().trim().min(1).max(500) }).strict(),
};

export interface GatewayOptions {
  service: TyrellService;
  /** TYRELL_SERVICE_TOKEN: the web server's credential. */
  token: string;
  log?: (s: string) => void;
}

const MAX_BODY = 64 * 1024;

/**
 * The service's HTTP API. /healthz is public; every /v1 route needs the web server's bearer token and the
 * signed-in owner's address (X-Tyrell-Owner, verified by the web server), and only ever shows or operates
 * that owner's accounts (anything else is a 404).
 */
export function gateway(o: GatewayOptions): Server {
  if (!o.token || o.token.length < 32) throw new Error("TYRELL_SERVICE_TOKEN must be at least 32 characters");
  const s = o.service;
  const general = new RateLimiter(120, 60_000);
  const writes = new RateLimiter(30, 60_000);
  const agent = new RateLimiter(6, 60_000);
  const creates = new RateLimiter(5, 60 * 60_000);
  const createsByIp = new RateLimiter(10, 60_000);

  return createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (e instanceof ServiceError) return send(res, e.status, { error: e.message, ...(e.detail !== undefined ? { detail: e.detail } : {}) });
      (o.log ?? console.error)(`[gateway] ${req.method} ${req.url?.split("?")[0]}: ${(e as Error).message}`);
      send(res, 500, { error: "internal error" });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://service");
    const path = url.pathname;
    if (req.method === "GET" && path === "/healthz") return send(res, 200, { ok: true });
    if (!path.startsWith("/v1/")) return send(res, 404, { error: "not found" });
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), o.token)) return send(res, 401, { error: "unauthorized" });
    const ownerRaw = String(req.headers["x-tyrell-owner"] ?? "");
    if (!isAddress(ownerRaw, { strict: false })) return send(res, 400, { error: "X-Tyrell-Owner must be the signed-in wallet address" });
    const owner: Address = checksum(ownerRaw);
    if (!general.allow(owner)) return send(res, 429, { error: "too many requests" });
    const ip = String(req.headers["x-tyrell-client-ip"] ?? req.socket.remoteAddress ?? "");

    const body = async <T>(schema: z.ZodType<T>): Promise<T> => {
      if (!/^application\/json\b/.test(String(req.headers["content-type"] ?? ""))) throw new ServiceError(415, "send JSON");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) throw new ServiceError(413, "request too large");
        chunks.push(c as Buffer);
      }
      let json: unknown;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        throw new ServiceError(400, "not JSON");
      }
      const r = schema.safeParse(json);
      if (!r.success) throw new ServiceError(400, "invalid request", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`));
      return r.data;
    };
    const write = () => {
      if (!writes.allow(owner)) throw new ServiceError(429, "too many changes; wait a minute");
    };

    const m = /^\/v1\/accounts\/(a_[0-9a-f]{16})(?:\/([a-z]+))?(?:\/([^/]{1,64}))?$/.exec(path);
    const id = m?.[1];
    const sub = m?.[2];
    const arg = m?.[3] ? decodeURIComponent(m[3]) : undefined;

    if (req.method === "GET" && path === "/v1/me") return send(res, 200, s.me(owner));
    if (req.method === "POST" && path === "/v1/accounts") {
      const b = await body(schemas.create);
      if (!creates.allow(owner) || !createsByIp.allow(ip)) throw new ServiceError(429, "too many new accounts; try again later");
      return send(res, 201, await s.createHosted(owner, b.chainId));
    }
    if (req.method === "POST" && path === "/v1/accounts/link") {
      const b = await body(schemas.link);
      write();
      return send(res, 201, await s.link(owner, b.url, b.token));
    }
    if (!id) return send(res, 404, { error: "not found" });

    // DELETE, or POST .../delete for callers whose lint forbids `method: "DELETE"` (NFR-07 rule)
    if ((req.method === "DELETE" && !sub) || (req.method === "POST" && sub === "delete" && !arg)) return send(res, 200, await s.deleteDraft(owner, id));
    if (req.method === "POST" && sub === "archive" && !arg) {
      write();
      return send(res, 200, await s.archive(owner, id));
    }
    if (req.method === "POST" && sub === "unarchive" && !arg) {
      write();
      return send(res, 200, await s.unarchive(owner, id));
    }
    if (req.method === "POST" && sub === "activate" && !arg) {
      const b = await body(schemas.activate);
      write();
      return send(res, 200, await s.activate(owner, id, { ...b.deployment, startBlock: String(b.deployment.startBlock) } as never));
    }
    if (req.method === "GET" && sub === "view" && !arg) return send(res, 200, await s.view(owner, id));
    if (req.method === "GET" && sub === "balance" && !arg) return send(res, 200, await s.balance(owner, id));
    if (req.method === "POST" && sub === "say" && !arg) {
      const b = await body(schemas.say);
      write();
      return send(res, 200, await s.say(owner, id, b.text));
    }
    if (req.method === "POST" && sub === "resolve" && !arg) {
      const b = await body(schemas.resolve);
      return send(res, 200, await s.resolveQieId(owner, id, b.qieId));
    }
    if (req.method === "POST" && sub === "payees" && !arg) {
      const b = await body(schemas.payee);
      write();
      return send(res, 200, await s.addPayee(owner, id, { label: b.label, capPerTx: b.capPerTx, capPerDay: b.capPerDay, ...(b.address ? { address: b.address as Address } : {}), ...(b.qieId ? { qieId: b.qieId } : {}) }));
    }
    if ((req.method === "DELETE" && sub === "payees" && arg) || (req.method === "POST" && sub === "removepayee" && arg)) {
      if (!/^[a-z0-9][a-z0-9 _-]{0,31}$/i.test(arg)) throw new ServiceError(400, "not a payee label");
      write();
      return send(res, 200, await s.removePayee(owner, id, arg));
    }
    if (req.method === "POST" && sub === "steward" && !arg) {
      const b = await body(schemas.steward);
      if (!agent.allow(owner)) throw new ServiceError(429, "the agent takes a few requests a minute; wait a moment");
      return send(res, 200, await s.steward(owner, id, b.message));
    }
    if (req.method === "POST" && sub === "quarantine" && !arg) {
      const b = await body(schemas.quarantine);
      if (!b.preview) write();
      return send(res, 200, await s.quarantine(owner, id, b as never));
    }
    if (req.method === "POST" && sub === "release" && !arg) {
      const b = await body(schemas.release);
      write();
      return send(res, 200, await s.release(owner, id, b.seedId, b.reason));
    }
    return send(res, 404, { error: "not found" });
  }
}


function send(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}
