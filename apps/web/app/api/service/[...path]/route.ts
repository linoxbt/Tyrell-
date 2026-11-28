import { sameOriginJson } from "@/lib/ai/guard";
import { sessionOf, sessionSecret } from "@/lib/session";
import { ACCOUNT_ID, serviceConfigured, serviceFetch, validate } from "@/lib/service";

export const dynamic = "force-dynamic";
// an agent turn (steward) can take a while: the model may call tools before it answers
export const maxDuration = 120;

const no = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

type Method = "GET" | "POST";
interface RouteDef {
  verb: Method;
  /** Our path, as segments; ":id" is an account id, ":label" a payee label. */
  ours: string[];
  /** The service's path for the given params. */
  service: (p: Record<string, string>) => string;
  /** Body validation (validate() kind); writes only. */
  kind?: string;
  timeoutMs?: number;
}

/*
 * The only service calls the browser can reach, each for the signed-in wallet only (X-Tyrell-Owner is set
 * here, from the checked session, never from the request). Everything else is 404.
 */
const ROUTES: RouteDef[] = [
  { verb: "GET", ours: ["me"], service: () => "/v1/me" },
  { verb: "POST", ours: ["accounts"], service: () => "/v1/accounts", kind: "create", timeoutMs: 30_000 },
  { verb: "POST", ours: ["accounts", ":id", "activate"], service: (p) => `/v1/accounts/${p.id}/activate`, kind: "activate", timeoutMs: 60_000 },
  { verb: "POST", ours: ["link"], service: () => "/v1/accounts/link", kind: "link", timeoutMs: 30_000 },
  { verb: "GET", ours: ["accounts", ":id", "balance"], service: (p) => `/v1/accounts/${p.id}/balance` },
  { verb: "POST", ours: ["accounts", ":id", "say"], service: (p) => `/v1/accounts/${p.id}/say`, kind: "say", timeoutMs: 60_000 },
  { verb: "POST", ours: ["accounts", ":id", "resolve"], service: (p) => `/v1/accounts/${p.id}/resolve`, kind: "resolve", timeoutMs: 60_000 },
  { verb: "POST", ours: ["accounts", ":id", "payees"], service: (p) => `/v1/accounts/${p.id}/payees`, kind: "payee", timeoutMs: 60_000 },
  { verb: "POST", ours: ["accounts", ":id", "removepayee", ":label"], service: (p) => `/v1/accounts/${p.id}/removepayee/${encodeURIComponent(p.label!)}`, timeoutMs: 60_000 },
  { verb: "POST", ours: ["accounts", ":id", "delete"], service: (p) => `/v1/accounts/${p.id}/delete`, timeoutMs: 30_000 },
  { verb: "POST", ours: ["accounts", ":id", "steward"], service: (p) => `/v1/accounts/${p.id}/steward`, kind: "steward", timeoutMs: 115_000 },
  { verb: "POST", ours: ["accounts", ":id", "quarantine"], service: (p) => `/v1/accounts/${p.id}/quarantine`, kind: "quarantine", timeoutMs: 60_000 },
  { verb: "POST", ours: ["accounts", ":id", "release"], service: (p) => `/v1/accounts/${p.id}/release`, kind: "release", timeoutMs: 60_000 },
];

function match(method: Method, segs: string[]): { def: RouteDef; params: Record<string, string> } | undefined {
  for (const def of ROUTES) {
    if (def.verb !== method || def.ours.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    def.ours.forEach((part, i) => {
      const s = segs[i]!;
      if (part === ":id") ok &&= ACCOUNT_ID.test(s) && Boolean((params.id = s));
      else if (part === ":label") ok &&= s.length > 0 && s.length <= 32 && /^[\x20-\x7e]+$/.test(s) && Boolean((params.label = s));
      else ok &&= part === s;
    });
    if (ok) return { def, params };
  }
  return undefined;
}

async function handle(req: Request, method: Method, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  if (!sessionSecret()) return no("sign-in is not configured", 503);
  const s = sessionOf(req);
  if (!s) return no("Sign in first.", 401);
  if (!serviceConfigured()) return no("no-service", 404);
  const segs = (await ctx.params).path.map((x) => decodeURIComponent(x));
  const m = match(method, segs);
  if (!m) return no("not found", 404);
  let body: Record<string, unknown> | undefined;
  if (method !== "GET") {
    const refused = sameOriginJson(req);
    if (refused) return no(refused, 403);
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return no("the body must be JSON", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return no("the body must be a JSON object", 400);
    if (m.def.kind) {
      const bad = validate(m.def.kind, body);
      if (bad) return no(bad, 400);
    }
  }
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || req.headers.get("x-real-ip") || undefined;
  const r = await serviceFetch(s.address, method, m.def.service(m.params), body, m.def.timeoutMs, process.env, ip);
  return Response.json(r.json, { status: r.status, headers: { "cache-control": "no-store" } });
}

export const GET = (req: Request, ctx: { params: Promise<{ path: string[] }> }) => handle(req, "GET", ctx);
export const POST = (req: Request, ctx: { params: Promise<{ path: string[] }> }) => handle(req, "POST", ctx);
