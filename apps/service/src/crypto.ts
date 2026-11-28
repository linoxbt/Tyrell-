import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Seals small secrets (keystore passphrases, view-API tokens) at rest under the service master secret
 * TYRELL_SERVICE_SECRET: AES-256-GCM with a key derived by HKDF-SHA256 and a context string (`aad`) that
 * binds each sealed value to its account and purpose, so one value cannot be swapped for another.
 */
export class Sealer {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (!secret || secret.length < 32) throw new Error("TYRELL_SERVICE_SECRET must be at least 32 characters (e.g. `openssl rand -hex 32`)");
    this.key = Buffer.from(hkdfSync("sha256", secret, "tyrell-service", "seal-v1", 32));
  }

  seal(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
  }

  open(sealed: string, aad: string): string {
    const [v, iv, ct, tag] = sealed.split(".");
    if (v !== "v1" || !iv || ct === undefined || !tag) throw new Error("not a sealed value");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  }
}

/** Constant-time comparison of two secrets of any length (compares their SHA-256 digests). */
export function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

export const randomSecret = (bytes = 24): string => randomBytes(bytes).toString("base64url");
export const randomId = (): string => `a_${randomBytes(8).toString("hex")}`;
