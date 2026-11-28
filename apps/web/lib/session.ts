import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getAddress, isAddress, type Address } from "viem";

/*
 * The console's sign-in session (server side only). After a Sign-In with Ethereum signature is checked
 * (app/api/auth/verify), the server sets one httpOnly cookie holding {address, exp}, signed with
 * HMAC-SHA256 under SESSION_SECRET. Nothing else is stored: no database, no server state.
 */

export const SESSION_COOKIE = "tyrell_session";
export const NONCE_COOKIE = "tyrell_nonce";
/** A session lasts at most 12 hours. */
export const SESSION_MAX_SECONDS = 12 * 3600;
/** A sign-in nonce is good for 10 minutes. */
export const NONCE_MAX_SECONDS = 600;

export interface SessionData {
  address: Address;
  /** Unix seconds. */
  exp: number;
}

const b64 = (b: Buffer) => b.toString("base64url");

/** The secret, or undefined when sign-in is not configured (never a built-in default). */
export function sessionSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const s = env.SESSION_SECRET;
  return s && s.length >= 32 ? s : undefined;
}

export function signSession(data: SessionData, secret: string): string {
  const body = b64(Buffer.from(JSON.stringify({ a: data.address, e: data.exp })));
  const mac = b64(createHmac("sha256", secret).update(`tyrell.session.v1.${body}`).digest());
  return `${body}.${mac}`;
}

/** The session in a cookie value, if its MAC is right, its address is valid and it has not expired. */
export function readSession(value: string | undefined, secret: string, now = Math.floor(Date.now() / 1000)): SessionData | undefined {
  if (!value) return undefined;
  const [body, mac, extra] = value.split(".");
  if (!body || !mac || extra !== undefined) return undefined;
  const want = createHmac("sha256", secret).update(`tyrell.session.v1.${body}`).digest();
  let got: Buffer;
  try {
    got = Buffer.from(mac, "base64url");
  } catch {
    return undefined;
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  try {
    const j = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { a?: unknown; e?: unknown };
    if (typeof j.a !== "string" || !isAddress(j.a) || typeof j.e !== "number" || !Number.isInteger(j.e)) return undefined;
    if (j.e <= now || j.e > now + SESSION_MAX_SECONDS + 60) return undefined;
    return { address: getAddress(j.a), exp: j.e };
  } catch {
    return undefined;
  }
}

export const newNonce = () => randomBytes(16).toString("hex");

/** One cookie out of a Cookie header. */
export function cookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/** Secure only over https, so the tests' plain-http server on 127.0.0.1 still gets the cookie. */
function secure(req: Request): boolean {
  const proto = req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  return proto.split(",")[0]!.trim() === "https";
}

export function setCookie(req: Request, name: string, value: string, maxAge: number): string {
  return [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`, ...(secure(req) ? ["Secure"] : [])].join("; ");
}

export const clearCookie = (req: Request, name: string) => setCookie(req, name, "", 0);

/** The signed-in address for this request, if any. */
export function sessionOf(req: Request, env: NodeJS.ProcessEnv = process.env): SessionData | undefined {
  const secret = sessionSecret(env);
  return secret ? readSession(cookie(req, SESSION_COOKIE), secret) : undefined;
}

/** The nonce cookie: the nonce and when it was issued, signed so a client cannot pick its own. */
export function signNonce(nonce: string, iat: number, secret: string): string {
  const mac = b64(createHmac("sha256", secret).update(`tyrell.nonce.v1.${nonce}.${iat}`).digest());
  return `${nonce}.${iat}.${mac}`;
}

export function readNonce(value: string | undefined, secret: string, now = Math.floor(Date.now() / 1000)): string | undefined {
  if (!value) return undefined;
  const [nonce, iatS, mac, extra] = value.split(".");
  if (!nonce || !iatS || !mac || extra !== undefined || !/^[0-9a-f]{32}$/.test(nonce) || !/^\d+$/.test(iatS)) return undefined;
  const iat = Number(iatS);
  if (iat > now + 60 || now - iat > NONCE_MAX_SECONDS) return undefined;
  const want = createHmac("sha256", secret).update(`tyrell.nonce.v1.${nonce}.${iat}`).digest();
  const got = Buffer.from(mac, "base64url");
  return got.length === want.length && timingSafeEqual(got, want) ? nonce : undefined;
}
