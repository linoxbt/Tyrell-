import { createSiweMessage } from "viem/siwe";
import type { LocalAccount } from "viem/accounts";

/** The Cookie header for every Set-Cookie in a response (name=value only). */
export function cookiesOf(r: Response): string {
  return r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ");
}

/**
 * Sign in to a running web app from Node, the way the browser does: nonce (cookie), a Sign-In with Ethereum
 * message signed by `key`, verify. Returns the verify response and the session cookie.
 */
export async function siweSignIn(
  url: string,
  key: LocalAccount,
  o: { chainId?: number; domain?: string; nonce?: string; expiresInMs?: number; origin?: string; signWith?: LocalAccount } = {},
): Promise<{ res: Response; cookie: string }> {
  const n = await fetch(`${url}/api/auth/nonce`);
  const { nonce } = (await n.json()) as { nonce: string };
  const nonceCookie = cookiesOf(n);
  const host = new URL(url).host;
  const now = new Date();
  const message = createSiweMessage({
    domain: o.domain ?? host,
    address: key.address,
    statement: "Sign in to Tyrell. This proves you hold this wallet. It is not a transaction and costs nothing.",
    uri: url,
    version: "1",
    chainId: o.chainId ?? 1983,
    nonce: o.nonce ?? nonce,
    issuedAt: now,
    expirationTime: new Date(now.getTime() + (o.expiresInMs ?? 3600_000)),
  });
  const signature = await (o.signWith ?? key).signMessage({ message });
  const res = await fetch(`${url}/api/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: nonceCookie, origin: o.origin ?? url },
    body: JSON.stringify({ message, signature }),
  });
  return { res, cookie: res.ok ? cookiesOf(res) : "" };
}
