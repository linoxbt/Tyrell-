import { describe, expect, it } from "vitest";
import { NONCE_MAX_SECONDS, SESSION_MAX_SECONDS, cookie, readNonce, readSession, sessionOf, sessionSecret, setCookie, signNonce, signSession } from "../lib/session";

const SECRET = "x".repeat(32);
const ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const now = 1_900_000_000;

describe("console session cookie", () => {
  it("round-trips a signed session", () => {
    const v = signSession({ address: ADDR, exp: now + 3600 }, SECRET);
    expect(readSession(v, SECRET, now)).toEqual({ address: ADDR, exp: now + 3600 });
  });

  it("refuses a tampered body, a tampered MAC, another secret, and junk", () => {
    const v = signSession({ address: ADDR, exp: now + 3600 }, SECRET);
    const [body, mac] = v.split(".") as [string, string];
    const other = Buffer.from(JSON.stringify({ a: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", e: now + 3600 })).toString("base64url");
    expect(readSession(`${other}.${mac}`, SECRET, now)).toBeUndefined();
    expect(readSession(`${body}.${mac.slice(0, -2)}AA`, SECRET, now)).toBeUndefined();
    expect(readSession(v, "y".repeat(32), now)).toBeUndefined();
    for (const junk of [undefined, "", "abc", `${body}.${mac}.x`, `${body}.`, "e30.e30"]) expect(readSession(junk, SECRET, now)).toBeUndefined();
  });

  it("refuses an expired session, and one that claims to last longer than 12 hours", () => {
    expect(readSession(signSession({ address: ADDR, exp: now - 1 }, SECRET), SECRET, now)).toBeUndefined();
    expect(readSession(signSession({ address: ADDR, exp: now }, SECRET), SECRET, now)).toBeUndefined();
    expect(readSession(signSession({ address: ADDR, exp: now + SESSION_MAX_SECONDS + 3600 }, SECRET), SECRET, now)).toBeUndefined();
  });

  it("is not configured without a SESSION_SECRET of at least 32 characters (no built-in default)", () => {
    expect(sessionSecret({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(sessionSecret({ SESSION_SECRET: "short" } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(sessionSecret({ SESSION_SECRET: SECRET } as unknown as NodeJS.ProcessEnv)).toBe(SECRET);
    const req = new Request("https://tyrell.example/api/view", { headers: { cookie: `tyrell_session=${signSession({ address: ADDR, exp: Math.floor(Date.now() / 1000) + 60 }, SECRET)}` } });
    expect(sessionOf(req, {} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(sessionOf(req, { SESSION_SECRET: SECRET } as unknown as NodeJS.ProcessEnv)?.address).toBe(ADDR);
  });
});

describe("sign-in nonce cookie", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  it("round-trips within 10 minutes and expires after", () => {
    const v = signNonce(nonce, now, SECRET);
    expect(readNonce(v, SECRET, now + 10)).toBe(nonce);
    expect(readNonce(v, SECRET, now + NONCE_MAX_SECONDS + 1)).toBeUndefined();
  });
  it("cannot be chosen by the client", () => {
    const v = signNonce(nonce, now, SECRET);
    const [, iat, mac] = v.split(".");
    expect(readNonce(`${"f".repeat(32)}.${iat}.${mac}`, SECRET, now)).toBeUndefined();
    expect(readNonce(`${nonce}.${now + 5}.${mac}`, SECRET, now)).toBeUndefined();
    expect(readNonce(v, "y".repeat(32), now)).toBeUndefined();
  });
});

describe("cookies", () => {
  it("reads one cookie and sets Secure only over https", () => {
    const req = new Request("http://127.0.0.1/x", { headers: { cookie: "a=1; tyrell_session=abc%2Edef; b=2" } });
    expect(cookie(req, "tyrell_session")).toBe("abc.def");
    expect(setCookie(req, "n", "v", 60)).not.toContain("Secure");
    expect(setCookie(new Request("https://tyrell.example/x"), "n", "v", 60)).toContain("Secure");
    expect(setCookie(new Request("http://internal/x", { headers: { "x-forwarded-proto": "https" } }), "n", "v", 60)).toMatch(/HttpOnly; SameSite=Lax; Max-Age=60; Secure$/);
  });
});
