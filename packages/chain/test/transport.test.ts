import { describe, expect, it } from "vitest";
import { createWalletClient, custom, defineChain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, toBytes } from "viem";
import { withoutFillTransaction } from "../src/index.js";

/**
 * A node that behaves like QIE testnet did on 2026-11-28: it offers eth_fillTransaction but fills in the
 * intrinsic gas only (21,000 + calldata), while eth_estimateGas is right. Every contract call sent with
 * the filled gas ran out of gas and reverted.
 */
function qieLikeNode() {
  const seen: string[] = [];
  const answer = (method: string): unknown => {
    switch (method) {
      case "eth_chainId":
        return "0x7bf";
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_estimateGas":
        return "0x170a8"; // 94,376: what the anchor call really needs
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_gasPrice":
        return "0x7";
      case "eth_getBlockByNumber":
        return { baseFeePerGas: "0x7", number: "0x1", hash: `0x${"11".repeat(32)}`, timestamp: "0x1", transactions: [] };
      case "eth_fillTransaction":
        return { raw: "0x", tx: { type: "0x2", chainId: "0x7bf", nonce: "0x0", gas: "0x6adc", maxFeePerGas: "0xe", maxPriorityFeePerGas: "0x0", to: `0x${"22".repeat(20)}`, value: "0x0", input: "0x" } };
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const transport = custom({
    async request({ method }: { method: string }) {
      seen.push(method);
      return answer(method);
    },
  });
  return { transport, seen };
}

const chain = defineChain({ id: 1983, name: "QIE Testnet", nativeCurrency: { name: "QIE", symbol: "QIE", decimals: 18 }, rpcUrls: { default: { http: ["http://unused"] } } });
const account = privateKeyToAccount(keccak256(toBytes("tyrell transport test key")));
const call = { to: `0x${"22".repeat(20)}` as Hex, data: `0x${"ab".repeat(600)}` as Hex };

describe("wallet transport on QIE (eth_fillTransaction fills intrinsic gas only)", () => {
  it("withoutFillTransaction makes viem estimate the gas instead, and the node never sees eth_fillTransaction", async () => {
    const node = qieLikeNode();
    const wallet = createWalletClient({ account, chain, transport: withoutFillTransaction(node.transport) });
    const req = await wallet.prepareTransactionRequest({ ...call, chain });
    expect(req.gas).toBe(94_376n);
    expect(node.seen).not.toContain("eth_fillTransaction");
    expect(node.seen).toContain("eth_estimateGas");
  });

  it("without it, viem takes the node's filled intrinsic gas (the bug this guards against)", async () => {
    const node = qieLikeNode();
    const wallet = createWalletClient({ account, chain, transport: node.transport });
    const req = await wallet.prepareTransactionRequest({ ...call, chain });
    expect(node.seen).toContain("eth_fillTransaction");
    expect(req.gas).toBe(0x6adcn);
  });

  it("other requests pass through unchanged", async () => {
    const node = qieLikeNode();
    const wallet = createWalletClient({ account, chain, transport: withoutFillTransaction(node.transport) });
    expect(await wallet.getChainId()).toBe(1983);
    expect(node.seen).toEqual(["eth_chainId"]);
  });
});
