import { createPublicClient, getAddress, http, isAddressEqual, keccak256, toBytes, type Address, type Hex, type PublicClient } from "viem";
import { guardedVaultAbi, laneRegistryAbi, memoryAnchorAbi, networks, QUSDC_MAINNET, tyrellLedgerAbi } from "@tyrell/chain";
import artifacts from "./artifacts.json" with { type: "json" };
import type { AccountRecord, DeploymentInput } from "./store.js";

type ContractName = keyof typeof artifacts;

/** The chains an account may be created on. 31337 (a local test chain) only when explicitly allowed. */
export function networkOf(chainId: number, allowLocal: boolean): "mainnet" | "testnet" | "local" {
  if (chainId === 1990) return "mainnet";
  if (chainId === 1983) return "testnet";
  if (chainId === 31337 && allowLocal) return "local";
  throw new Error(`chain ${chainId} is not supported (QIE mainnet 1990 or testnet 1983)`);
}

/** Two RPC endpoints for a chain: QIE_RPC_URLS overrides (tests), else the full-node list. */
export function rpcsFor(chainId: number, allowLocal: boolean, env: NodeJS.ProcessEnv = process.env): string[] {
  const net = networkOf(chainId, allowLocal);
  if (env.QIE_RPC_URLS) return env.QIE_RPC_URLS.split(",").map((s) => s.trim()).filter(Boolean);
  if (net === "local") return ["http://127.0.0.1:8545", "http://127.0.0.1:8545"];
  return [...networks[net].rpcs];
}

export const clientsFor = (rpcs: string[]): [PublicClient, PublicClient] => {
  const one = (url: string) => createPublicClient({ transport: http(url, { retryCount: 2, timeout: 15_000 }) }) as PublicClient;
  return [one(rpcs[0]!), one(rpcs[1] ?? rpcs[0]!)];
};

/** The runtime bytecode with the immutable ranges zeroed (they hold per-deployment values). */
function masked(code: Hex, ranges: Array<[number, number]>): string {
  const b = Buffer.from(code.slice(2), "hex");
  for (const [start, len] of ranges) if (start + len <= b.length) b.fill(0, start, start + len);
  return b.toString("hex");
}

export function bytecodeMatches(name: ContractName, code: Hex): boolean {
  const a = artifacts[name] as { runtime: string; immutables: Array<[number, number]> };
  return code !== "0x" && masked(code, a.immutables) === masked(a.runtime as Hex, a.immutables);
}

const SIGNER_ROLE = keccak256(toBytes("SIGNER_ROLE"));
const ADMIN_ROLE = `0x${"0".repeat(64)}` as Hex;

/**
 * Everything an account's activation must prove on-chain, read through two endpoints that must agree.
 * Returns user-readable failures; empty means the deployment is this account's and is genuine.
 */
export async function verifyDeployment(rec: AccountRecord, d: DeploymentInput, rpcs: string[]): Promise<string[]> {
  if (!rec.addresses || !rec.acct) return ["this account has no keys"];
  const [a, b] = clientsFor(rpcs);
  const read = async (c: PublicClient) => {
    const [codes, head] = await Promise.all([
      Promise.all((["laneRegistry", "memoryAnchor", "tyrellLedger", "guardedVault"] as const).map((k) => c.getCode({ address: d[k] }).then((x) => x ?? "0x"))),
      c.getBlockNumber(),
    ]);
    const r = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<T | undefined> =>
      c.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }).then((x) => x as T, () => undefined);
    const [owner, k1, k2, k3, k4, acct, submitter, anchorRegistry, ledgerRegistry, vaultLedger, ownerAdmin, signerRole, tokenCode] = await Promise.all([
      r<Address>(d.laneRegistry, laneRegistryAbi, "owner"),
      r<Address>(d.laneRegistry, laneRegistryAbi, "activeKey", [1]),
      r<Address>(d.laneRegistry, laneRegistryAbi, "activeKey", [2]),
      r<Address>(d.laneRegistry, laneRegistryAbi, "activeKey", [3]),
      r<Address>(d.laneRegistry, laneRegistryAbi, "activeKey", [4]),
      r<Hex>(d.memoryAnchor, memoryAnchorAbi, "acct"),
      r<Address>(d.memoryAnchor, memoryAnchorAbi, "submitter"),
      r<Address>(d.memoryAnchor, memoryAnchorAbi, "registry"),
      r<Address>(d.tyrellLedger, tyrellLedgerAbi, "registry"),
      r<Address>(d.guardedVault, guardedVaultAbi, "ledger"),
      r<boolean>(d.guardedVault, guardedVaultAbi, "hasRole", [ADMIN_ROLE, rec.owner]),
      r<boolean>(d.guardedVault, guardedVaultAbi, "hasRole", [SIGNER_ROLE, rec.addresses!.signer]),
      c.getCode({ address: d.token }).then((x) => x ?? "0x"),
    ]);
    return { codes, head, owner, keys: [k1, k2, k3, k4], acct, submitter, anchorRegistry, ledgerRegistry, vaultLedger, ownerAdmin, signerRole, tokenCode };
  };
  let x: Awaited<ReturnType<typeof read>>;
  try {
    const [ra, rb] = await Promise.all([read(a), read(b)]);
    const same = (p: unknown, q: unknown) => JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? "" : v)) === JSON.stringify(q, (_k, v) => (typeof v === "bigint" ? "" : v));
    if (!same({ ...ra, head: 0 }, { ...rb, head: 0 })) return ["the two RPC endpoints disagree about these contracts; try again in a minute"];
    x = ra;
  } catch (e) {
    return [`could not read the chain: ${(e as Error).message.split("\n")[0]}`];
  }

  const fail: string[] = [];
  const eq = (p?: string, q?: string) => !!p && !!q && isAddressEqual(p as Address, q as Address);
  const names = ["LaneRegistry", "MemoryAnchor", "TyrellLedger", "GuardedVault"] as const;
  const keys = ["laneRegistry", "memoryAnchor", "tyrellLedger", "guardedVault"] as const;
  names.forEach((n, i) => {
    const at = d[keys[i]!];
    if (x.codes[i] === "0x") fail.push(`${n}: there is no contract at ${at}`);
    else if (!bytecodeMatches(n, x.codes[i] as Hex)) fail.push(`${n}: the contract at ${at} is not Tyrell's ${n} (its code differs)`);
  });
  if (fail.length) return fail;
  if (!eq(x.owner, rec.owner)) fail.push(`LaneRegistry: its owner is ${x.owner ?? "unknown"}, not your wallet ${rec.owner}`);
  (["user", "agent", "wallet", "control"] as const).forEach((role, i) => {
    if (!eq(x.keys[i], rec.addresses![role])) fail.push(`LaneRegistry: the active ${role} key is ${x.keys[i] && !/^0x0{40}$/i.test(x.keys[i]!) ? x.keys[i] : "not set"}; it must be this account's ${role} key ${rec.addresses![role]}`);
  });
  if ((x.acct ?? "").toLowerCase() !== rec.acct.toLowerCase()) fail.push(`MemoryAnchor: its account id is ${x.acct ?? "unknown"}, not this account's ${rec.acct}`);
  if (!eq(x.submitter, rec.addresses.submitter)) fail.push(`MemoryAnchor: its submitter is ${x.submitter ?? "unknown"}; it must be this account's submitter ${rec.addresses.submitter}`);
  if (!eq(x.anchorRegistry, d.laneRegistry)) fail.push("MemoryAnchor: it points at a different LaneRegistry");
  if (!eq(x.ledgerRegistry, d.laneRegistry)) fail.push("TyrellLedger: it points at a different LaneRegistry");
  if (!eq(x.vaultLedger, d.tyrellLedger)) fail.push("GuardedVault: it points at a different TyrellLedger");
  if (!x.ownerAdmin) fail.push(`GuardedVault: your wallet ${rec.owner} is not its admin`);
  if (!x.signerRole) fail.push(`GuardedVault: this account's signer ${rec.addresses.signer} does not hold its signer role`);
  if (rec.chainId === 1990 && !eq(d.token, QUSDC_MAINNET)) fail.push(`token: on QIE mainnet it must be QUSDC ${QUSDC_MAINNET}`);
  if (x.tokenCode === "0x") fail.push(`token: there is no contract at ${d.token}`);
  const start = BigInt(d.startBlock);
  if (start < 1n || start > x.head) fail.push(`startBlock ${d.startBlock} must be the block the contracts were deployed in (the chain is at ${x.head})`);
  return fail;
}

export const checksum = (a: string): Address => getAddress(a);
