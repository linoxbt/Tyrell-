import { sameOriginJson } from "@/lib/ai/guard";
import { SESSION_COOKIE, clearCookie } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Sign out: clears the session cookie. */
export async function POST(req: Request) {
  const bad = sameOriginJson(req);
  if (bad) return Response.json({ error: bad }, { status: 403 });
  return Response.json({ ok: true }, { headers: { "set-cookie": clearCookie(req, SESSION_COOKIE), "cache-control": "no-store" } });
}
