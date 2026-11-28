import { NONCE_COOKIE, NONCE_MAX_SECONDS, newNonce, sessionSecret, setCookie, signNonce } from "@/lib/session";

export const dynamic = "force-dynamic";

/** A fresh sign-in nonce. It is also kept (signed) in an httpOnly cookie, and verify checks the two match. */
export async function GET(req: Request) {
  const secret = sessionSecret();
  if (!secret) return Response.json({ error: "sign-in is not configured" }, { status: 503 });
  const nonce = newNonce();
  const iat = Math.floor(Date.now() / 1000);
  return Response.json(
    { nonce },
    { headers: { "set-cookie": setCookie(req, NONCE_COOKIE, signNonce(nonce, iat, secret), NONCE_MAX_SECONDS), "cache-control": "no-store" } },
  );
}
