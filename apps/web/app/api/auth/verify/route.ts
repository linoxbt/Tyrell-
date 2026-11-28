import { getAddress, isHex, verifyMessage, type Hex } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { sameOriginJson } from "@/lib/ai/guard";
import { SIGNIN_CHAINS, liveView } from "@/lib/console-server";
import { NONCE_COOKIE, SESSION_COOKIE, SESSION_MAX_SECONDS, clearCookie, cookie, readNonce, sessionSecret, setCookie, signSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const fail = (error: string, status = 401) => Response.json({ error }, { status });

/**
 * Sign-In with Ethereum: checks the signed message (this site's domain, the nonce from our cookie, not
 * expired, a QIE chain or the live deployment's chain) and the signature, then sets the session cookie.
 */
export async function POST(req: Request) {
  const secret = sessionSecret();
  if (!secret) return fail("sign-in is not configured", 503);
  const bad = sameOriginJson(req);
  if (bad) return fail(bad, 403);
  let body: { message?: unknown; signature?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return fail("the body must be JSON", 400);
  }
  if (typeof body.message !== "string" || body.message.length > 4000 || typeof body.signature !== "string" || !isHex(body.signature)) return fail("message and signature are required", 400);
  const message = body.message;
  const signature = body.signature as Hex;

  const nonce = readNonce(cookie(req, NONCE_COOKIE), secret);
  if (!nonce) return fail("the sign-in request expired; try again");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  const fields = parseSiweMessage(message);
  if (!fields.address || !fields.chainId) return fail("not a sign-in message", 400);
  if (!validateSiweMessage({ message: fields, domain: host, nonce })) return fail("this sign-in message is not for this site, or it expired");
  if (!fields.expirationTime) return fail("the sign-in message must expire", 400);
  let chains = SIGNIN_CHAINS;
  if (!chains.includes(fields.chainId)) {
    const live = await liveView().catch(() => undefined);
    if (live) chains = [...chains, live.chainId];
  }
  if (!chains.includes(fields.chainId)) return fail(`sign in on QIE (chain ${SIGNIN_CHAINS.join(" or ")})`, 400);

  let ok = false;
  try {
    ok = await verifyMessage({ address: fields.address, message, signature });
  } catch {
    ok = false;
  }
  if (!ok) return fail("the signature does not match the address");

  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + SESSION_MAX_SECONDS, Math.floor(fields.expirationTime.getTime() / 1000));
  const address = getAddress(fields.address);
  const headers = new Headers({ "cache-control": "no-store" });
  headers.append("set-cookie", setCookie(req, SESSION_COOKIE, signSession({ address, exp }, secret), exp - now));
  headers.append("set-cookie", clearCookie(req, NONCE_COOKIE));
  return Response.json({ address, exp }, { headers });
}
