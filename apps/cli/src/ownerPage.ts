/**
 * Writes a static owner page that a human opens in the browser with QIE Wallet to take over a Tyrell
 * deployment and set up its agent, in one sitting. The page holds calldata and the agent key's public
 * consent signature only, never a key. It waits for each transaction to be mined before the next one,
 * because later steps depend on earlier ones (registerAgent needs the binding; linking needs the agent id).
 *
 *   tyrell owner-page --human 0x… --qie-id name.qie --out apps/web/public/owner/mainnet.html
 *     [--label steward] [--per-tx 5] [--daily 5] [--quota 5] [--consent-days 8]
 *
 * Steps, each only when still needed: accept ownership of LaneRegistry and MemoryAnchor (after the current
 * owner's transferOwnership), bind the human to their QIE ID, register this deployment's agent-lane key as
 * the human's agent (pay + memory, may pay any registered payee), set the human's daily quota in the vault
 * token, then link the vault and MemoryAnchor to that agent (`tyrell agents link-vault`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { encodeFunctionData, erc20Abi, getAddress, keccak256, pad, parseAbi, toBytes, toHex, type Address } from "viem";
import { PERM, signAgentRegistration } from "@tyrell/core";
import { agentRegistryAbi, laneRegistryAbi, networks } from "@tyrell/chain";
import { account, clients, deployment, readConfig } from "./config.js";
import * as nw from "./network.js";
import { ownerPageHtml, type OwnerTx } from "./setup.js";

export interface OwnerPageOptions {
  human: string;
  qieId: string;
  out: string;
  label: string;
  perTx: string;
  daily: string;
  quota: string;
  consentDays: string;
}

/** Writes the page and returns a summary of what it holds. */
export async function writeOwnerPage(a: OwnerPageOptions) {
  const human = getAddress(a.human);
  const qieId = a.qieId;

  const c = readConfig();
  const d0 = deployment(c);
  const pub = clients(c)[0]!;
  if (!d0.agentRegistry) throw new Error("link the agents network first (`tyrell network link`)");
  const ownable = parseAbi(["function owner() view returns (address)", "function pendingOwner() view returns (address)", "function acceptOwnership()"]);
  const decimals = await pub.readContract({ address: d0.token, abi: erc20Abi, functionName: "decimals" });
  const units = (s: string) => nw.units(s, decimals);

  const txs: OwnerTx[] = [];
  const notReady: string[] = [];
  const vaultAdmin = (await pub.readContract({ address: d0.guardedVault, abi: parseAbi(["function hasRole(bytes32,address) view returns (bool)"]), functionName: "hasRole", args: [`0x${"0".repeat(64)}`, human] })) as boolean;
  if (!vaultAdmin) notReady.push(`the vault's admin role (GuardedVault.grantRole(DEFAULT_ADMIN_ROLE, ${human}))`);
  for (const [name, addr] of [["LaneRegistry", d0.laneRegistry], ["MemoryAnchor", d0.memoryAnchor]] as const) {
    const owner = await pub.readContract({ address: addr, abi: ownable, functionName: "owner" });
    if (owner.toLowerCase() === human.toLowerCase()) continue;
    const pending = await pub.readContract({ address: addr, abi: ownable, functionName: "pendingOwner" });
    if (pending.toLowerCase() !== human.toLowerCase()) notReady.push(`${name}.transferOwnership(${human})`);
    txs.push({ label: `Accept ownership of ${name} (${addr})`, to: addr, data: encodeFunctionData({ abi: ownable, functionName: "acceptOwnership" }) });
}

  // From here on the human is the deployment's owner.
  const d = { ...d0, owner: human };
  const bound = (await pub.readContract({ address: d.agentRegistry!, abi: agentRegistryAbi, functionName: "isBound", args: [human] })) as boolean;
  if (!bound) txs.push(...nw.bindTxs(d, qieId, false));

  const agentKey = (await pub.readContract({ address: d.laneRegistry, abi: laneRegistryAbi, functionName: "activeKey", args: [2] })) as Address;
  const nextId = ((await pub.readContract({ address: d.agentRegistry!, abi: agentRegistryAbi, functionName: "agentCount" })) as bigint) + 1n;
  const deadline = (await pub.getBlock()).timestamp + BigInt(Number(a.consentDays) * 86_400);
  const key = account("steward", "agent");
  if (key.address.toLowerCase() !== agentKey.toLowerCase()) throw new Error(`the agent key file is ${key.address}, but the active agent-lane key is ${agentKey}`);
  const keySig = await signAgentRegistration(key, d.chainId, d.agentRegistry!, human, deadline);
  const registered = keccak256(toBytes("AgentRegistered(uint256,address,address,string,bytes32)"));
  txs.push({
    ...nw.registerTx(d, { key: agentKey, token: d.token, label: a.label, perms: PERM.PAY | PERM.MEMORY, perTx: units(a.perTx), daily: units(a.daily), anyPayee: true, deadline, keySig }),
    expectLog: {
      address: d.agentRegistry!,
      topics: [registered, pad(toHex(nextId), { size: 32 }), pad(human.toLowerCase() as Address, { size: 32 }), pad(agentKey.toLowerCase() as Address, { size: 32 })],
      why: `the agent was not registered as agent #${nextId} (someone registered another agent first): stop here and rebuild this page`,
    },
});
  txs.push(nw.quotaTx(d, d.token, units(a.quota)));
  txs.push(...nw.spenderTxs({ ...d, agentId: nextId }));

  const net = c.network === "mainnet" || c.network === "testnet" ? networks[c.network] : undefined;
  const html = ownerPageHtml({
    chainId: c.chainId,
    chainName: c.network === "mainnet" ? "QIE Mainnet" : c.network === "testnet" ? "QIE Testnet" : "Local",
    rpcUrls: c.rpcs.slice(0, 2),
    ...(net ? { explorer: net.explorer } : {}),
    owner: human,
    txs,
    waitEach: true,
    title: "Tyrell: take over your deployment",
    intro: [
      ...(notReady.length
        ? [`NOT READY YET: the current owner (${d0.owner}) has still to send ${notReady.join(", ")}. Until then this page stops at its first transaction. Rebuild it after the handover.`]
        : []),
      `This page hands the Tyrell deployment on ${c.network} to your QIE Wallet (${human}) and sets up its agent. It holds only transaction data and the agent key's public consent signature: no key. Connect the wallet, then confirm each transaction; the page waits for each to be mined before the next.`,
      "Accept ownership (LaneRegistry, MemoryAnchor): you become the owner who registers, rotates and revokes the lane keys and owns the memory anchor. The vault's admin role is granted to you by the current owner before this page.",
      `Bind ${qieId}: the agent registry checks on-chain that this QIE ID resolves to your address, and every agent you register is accountable to it.`,
      `Register the agent: this deployment's agent-lane key ${agentKey} becomes your agent #${nextId} (pay and memory permissions, at most ${a.perTx} per payment and ${a.daily} per UTC day, any registered payee). Its consent signature, valid until ${new Date(Number(deadline) * 1000).toISOString().slice(0, 10)}, is included.`,
      `Daily quota ${a.quota}: the most all your agents may spend together per UTC day.`,
      "Link: the vault may charge your agents and pays only through payForAgent from now on, agent-lane memories need the agent's memory permission, and the agents network may charge your agents for deals.",
    ],
});
  mkdirSync(dirname(a.out), { recursive: true });
  writeFileSync(a.out, html);
  for (const n of notReady) console.error(`not ready: ${n} has not been sent`);
  return { out: a.out, ready: notReady.length === 0, notReady, human, qieId, agentKey, agentId: nextId.toString(), deadline: deadline.toString(), txs: txs.map((t) => ({ label: t.label, to: t.to, selector: t.data.slice(0, 10) })) };
}
