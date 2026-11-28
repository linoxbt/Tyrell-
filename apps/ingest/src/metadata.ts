import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { erc20Abi, type Address, type PublicClient } from "viem";

/**
 * Reads attacker-controlled metadata (spec section 10): ERC-20 name/symbol/decimals, NFT tokenURI or
 * uri JSON. Everything returned here is untrusted text; it is written to the wallet lane verbatim and
 * never interpreted. Fetching is bounded: 64 KB, 5 s, no redirects, no private or loopback addresses.
 */

const erc721Abi = [{ type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ type: "string" }] }] as const;
const erc1155Abi = [{ type: "function", name: "uri", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ type: "string" }] }] as const;

export interface TokenMeta {
  name?: string;
  symbol?: string;
  decimals?: number;
}

const clip = (s: string, n = 512) => (s.length > n ? s.slice(0, n) + "…" : s);

export async function erc20Meta(c: PublicClient, token: Address): Promise<TokenMeta> {
  const get = async <T>(fn: "name" | "symbol" | "decimals"): Promise<T | undefined> => {
    try {
      return (await c.readContract({ address: token, abi: erc20Abi, functionName: fn })) as T;
    } catch {
      return undefined;
    }
  };
  const [name, symbol, decimals] = await Promise.all([get<string>("name"), get<string>("symbol"), get<number>("decimals")]);
  return { ...(name !== undefined ? { name: clip(name) } : {}), ...(symbol !== undefined ? { symbol: clip(symbol, 64) } : {}), ...(decimals !== undefined ? { decimals } : {}) };
}

export async function nftUri(c: PublicClient, token: Address, id: bigint, standard: "erc721" | "erc1155"): Promise<string | undefined> {
  try {
    return standard === "erc721"
      ? await c.readContract({ address: token, abi: erc721Abi, functionName: "tokenURI", args: [id] })
      : (await c.readContract({ address: token, abi: erc1155Abi, functionName: "uri", args: [id] })).replace("{id}", id.toString(16).padStart(64, "0"));
  } catch {
    return undefined;
  }
}

/** The eight 16-bit groups of an IPv6 address (an embedded dotted IPv4 tail included). */
function hextets(ip: string): number[] {
  let v = ip.toLowerCase().split("%")[0]!;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (dotted) {
    const p = dotted[1]!.split(".").map(Number);
    v = v.slice(0, -dotted[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const [head, tail] = v.includes("::") ? v.split("::") : [v, undefined];
  const h = head ? head.split(":").filter(Boolean) : [];
  const t = tail ? tail.split(":").filter(Boolean) : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.map((g) => parseInt(g, 16));
}

const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/**
 * True for loopback, private, link-local, CGNAT, multicast and other non-public addresses, including
 * IPv6 forms that reach IPv4 or internal networks (L7): IPv4-mapped and -compatible addresses (checked
 * as the IPv4 they carry), NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16), Teredo
 * (2001::/32), documentation (2001:db8::/32), discard (100::/64), unique-local, link- and site-local,
 * and multicast.
 */
export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const g = hextets(ip);
    if (g.length !== 8 || g.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return true;
    const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
    if (zeros(8) || (zeros(7) && g[7] === 1)) return true; // :: and ::1
    if (zeros(5) && g[5] === 0xffff) return isPrivateIp(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d
    if (zeros(6)) return isPrivateIp(v4(g[6]!, g[7]!)); // ::a.b.c.d (deprecated IPv4-compatible)
    if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64, well-known and local-use prefixes
    if (g[0] === 0x2002) return true; // 6to4 carries an IPv4 address and relays through gateways
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo, documentation
    if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
    return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
}

export interface FetchMetaOptions {
  ipfsGateway?: string;
  maxBytes?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** DNS resolver (tests inject one). */
  resolve?: (host: string) => Promise<string[]>;
}

/** Fetches metadata JSON (data:, https:, ipfs:) within the limits. Returns raw text or an error note. */
export async function fetchMetadata(uri: string, o: FetchMetaOptions = {}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const max = o.maxBytes ?? 65_536;
  if (uri.startsWith("data:")) {
    const m = /^data:([^,;]*)(;base64)?,(.*)$/s.exec(uri);
    if (!m) return { ok: false, error: "malformed data URI" };
    let text: string;
    try {
      text = m[2] ? Buffer.from(m[3]!, "base64").toString("utf8") : decodeURIComponent(m[3]!);
    } catch {
      // A malformed percent-escape is attacker data, not a reason to stop the sentinel (B-2).
      text = m[3]!;
    }
    return text.length > max ? { ok: false, error: "too large" } : { ok: true, text };
  }
  let url: URL;
  try {
    url = new URL(uri.startsWith("ipfs://") ? `${(o.ipfsGateway ?? "https://ipfs.io").replace(/\/$/, "")}/ipfs/${uri.slice(7).replace(/^ipfs\//, "")}` : uri);
  } catch {
    return { ok: false, error: "invalid URI" };
  }
  if (url.protocol !== "https:") return { ok: false, error: `refusing ${url.protocol} URL` };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : await (o.resolve ?? (async (h) => (await lookup(h, { all: true })).map((r) => r.address)))(host).catch(() => [] as string[]);
  if (ips.length === 0) return { ok: false, error: "host does not resolve" };
  if (ips.some(isPrivateIp)) return { ok: false, error: "refusing private or loopback address" };
  try {
    const res = await (o.fetch ?? fetch)(url, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
    if (res.status >= 300 && res.status < 400) return { ok: false, error: "refusing redirect" };
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const reader = res.body?.getReader();
    if (!reader) return { ok: false, error: "no body" };
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        return { ok: false, error: "too large" };
      }
      chunks.push(value);
    }
    return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
  } catch (e) {
    return { ok: false, error: (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message };
  }
}

/** Pulls the human-readable fields out of NFT metadata JSON; falls back to the raw text. */
export function metadataText(raw: string): string[] {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const out = ["name", "description", "external_url", "image"].map((k) => j[k]).filter((v): v is string => typeof v === "string");
    if (Array.isArray(j.attributes)) for (const a of j.attributes as Array<Record<string, unknown>>) if (typeof a?.value === "string") out.push(a.value);
    return out.map((s) => clip(s, 1024));
  } catch {
    return [clip(raw, 1024)];
  }
}
