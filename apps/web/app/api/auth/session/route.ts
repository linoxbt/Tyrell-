import { sessionOf, sessionSecret } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Who is signed in: {address, exp}, or 401. */
export async function GET(req: Request) {
  if (!sessionSecret()) return Response.json({ error: "sign-in is not configured" }, { status: 503, headers: { "cache-control": "no-store" } });
  const s = sessionOf(req);
  return s ? Response.json(s, { headers: { "cache-control": "no-store" } }) : Response.json({ error: "not signed in" }, { status: 401, headers: { "cache-control": "no-store" } });
}
