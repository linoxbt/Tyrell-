import { createPublicClient, getAddress, http, isAddress, type Address } from "viem";

/*
 * Server-side pieces of the console's access check: the live view from control (TYRELL_API_URL) and the
 * deployment's owner, read on-chain from LaneRegistry.owner(). Only the owner's signed-in wallet is served
 * the view. (Copied chain RPCs: the web app deploys on its own and does not import workspace packages.)
 */

/** Public RPCs per chain (as in packages/chain networks). TYRELL_OWNER_RPC_URL overrides them (tests, private nodes). */
export const PUBLIC_RPCS: Record<number, string[]> = {
  1990: ["https://rpc1mainnet.qie.digital", "https://rpc2mainnet.qie.digital"],
  1983: ["https://rpc5testnet.qie.digital", "https://rpc4testnet.qie.digital"],
};

/** Chains a sign-in message may name: QIE mainnet and testnet, plus the live deployment's own chain. */
export const SIGNIN_CHAINS = [1990, 1983];

export interface LiveView {
  text: string;
  chainId: number;
  laneRegistry?: Address;
  /** Older views name only MemoryAnchor; its registry() is the LaneRegistry. */
  memoryAnchor?: Address;
}

const LIVE_TTL_MS = 5_000;
let liveCache: { at: number; api: string; v: LiveView } | undefined;

/** Control's view document through TYRELL_API_URL, or undefined when no live deployment is configured. */
export async function liveView(env: NodeJS.ProcessEnv = process.env, fresh = false): Promise<LiveView | undefined> {
  const api = env.TYRELL_API_URL;
  if (!api) return undefined;
  if (!fresh && liveCache && liveCache.api === api && Date.now() - liveCache.at < LIVE_TTL_MS) return liveCache.v;
  const token = env.TYRELL_API_TOKEN;
  const r = await fetch(`${api.replace(/\/$/, "")}/api/view`, {
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  if (!r.ok) throw new Error(`control's view API answered ${r.status}`);
  const text = await r.text();
  const doc = JSON.parse(text) as { chainId?: unknown; contracts?: Record<string, unknown> };
  const addr = (k: string) => {
    const a = doc.contracts?.[k];
    return typeof a === "string" && isAddress(a) ? getAddress(a) : undefined;
  };
  const reg = addr("laneRegistry");
  const anchor = addr("memoryAnchor");
  const v: LiveView = { text, chainId: Number(doc.chainId), ...(reg ? { laneRegistry: reg } : {}), ...(anchor ? { memoryAnchor: anchor } : {}) };
  liveCache = { at: Date.now(), api, v };
  return v;
}

const OWNER_TTL_MS = 60_000;
const ownerCache = new Map<string, { at: number; owner: Address }>();
const ownerAbi = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "registry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/**
 * LaneRegistry.owner() of the deployment, read through the chain's public RPC (cached for a minute). The
 * registry is the view's laneRegistry, or else MemoryAnchor.registry().
 */
export async function deploymentOwner(chainId: number, where: { laneRegistry?: Address; memoryAnchor?: Address }, env: NodeJS.ProcessEnv = process.env): Promise<Address> {
  const key = `${chainId}:${(where.laneRegistry ?? where.memoryAnchor ?? "").toLowerCase()}`;
  if (!where.laneRegistry && !where.memoryAnchor) throw new Error("the view names no LaneRegistry or MemoryAnchor");
  const hit = ownerCache.get(key);
  if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.owner;
  const urls = env.TYRELL_OWNER_RPC_URL ? [env.TYRELL_OWNER_RPC_URL] : (PUBLIC_RPCS[chainId] ?? []);
  if (!urls.length) throw new Error(`no RPC for chain ${chainId} (set TYRELL_OWNER_RPC_URL)`);
  let last: unknown;
  for (const url of urls) {
    try {
      const c = createPublicClient({ transport: http(url, { timeout: 8_000, retryCount: 0 }) });
      const registry = where.laneRegistry ?? (await c.readContract({ address: where.memoryAnchor!, abi: ownerAbi, functionName: "registry" }));
      const owner = getAddress(await c.readContract({ address: registry, abi: ownerAbi, functionName: "owner" }));
      ownerCache.set(key, { at: Date.now(), owner });
      return owner;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`could not read the deployment's owner: ${(last as Error)?.message ?? last}`);
}

/** For tests. */
export function resetConsoleCaches() {
  liveCache = undefined;
  ownerCache.clear();
}
