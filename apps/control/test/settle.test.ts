import { keccak256, toBytes, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { checkRules, type Id16 } from "@tyrell/core";
import { RemoteError } from "@tyrell/ipc";
import { Payments } from "../src/payments.js";

/**
 * Settling a payment from the chain (H1), with fake endpoints: the signer's errors never decide the
 * outcome on their own, and every settlement read is cross-checked on two endpoints.
 */
const key = privateKeyToAccount(keccak256(toBytes("settle-test control")));
const dep = { chainId: 1983, guardedVault: "0x000000000000000000000000000000000000beef", laneRegistry: "0x000000000000000000000000000000000000dead", startBlock: 0n } as const;
const DECISION = `0x${"11".repeat(16)}` as Id16;
const PAID_TX = `0x${"ab".repeat(32)}` as Hex;

function endpoint(o: { used: boolean; nonce?: number; reads?: string[] }): PublicClient {
  return {
    readContract: async ({ functionName }: { functionName: string }) => {
      o.reads?.push(functionName);
      if (functionName === "decisionUsed") return o.used;
      throw new Error(functionName);
    },
    getContractEvents: async () => (o.used ? [{ args: { decisionId: DECISION }, transactionHash: PAID_TX }] : []),
    getTransactionReceipt: async () => {
      throw new Error("not found");
    },
    getTransactionCount: async () => o.nonce ?? 0,
    waitForTransactionReceipt: async () => {
      throw new Error("timeout");
    },
  } as unknown as PublicClient;
}

const payments = (clients: PublicClient[], signer: () => Promise<{ txHash: Hex; nonce?: number }>) =>
  new Payments({ control: { deployment: dep } as never, clients, controlKey: key, signerAddress: key.address, signer, settlePollMs: 10, settleGraceMs: 0 });
const req = (ttl = 0) => ({ chainId: 1983, vault: dep.guardedVault, payeeId: `0x${"22".repeat(32)}` as Hex, token: dep.guardedVault, amount: 5n, decisionId: DECISION, deadline: BigInt(Math.floor(Date.now() / 1000) - 1 + ttl) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pay = (p: Payments, r = req()) => (p as any).pay(r, 0n) as Promise<{ status: string; txHash?: Hex; payError?: string }>;

describe("H1: settling a payment after a signer error", () => {
  it("an error the signer did not mark NOT_SENT is not 'failed': the chain says it paid", async () => {
    const reads: string[] = [];
    const p = payments([endpoint({ used: true, reads }), endpoint({ used: true })], async () => {
      throw new RemoteError("already known"); // e.g. a retried broadcast after a 504
    });
    expect(await pay(p)).toMatchObject({ status: "paid", txHash: PAID_TX });
    expect(reads).toContain("decisionUsed");
  });

  it("NOT_SENT is final: nothing was broadcast, nothing is read", async () => {
    const reads: string[] = [];
    const p = payments([endpoint({ used: true, reads }), endpoint({ used: true })], async () => {
      throw new RemoteError("NOT_SENT: simulation failed");
    });
    expect(await pay(p)).toMatchObject({ status: "failed" });
    expect(reads).toEqual([]);
  });

  it("endpoints that disagree settle nothing: the outcome stays unknown (and the payee blocked)", async () => {
    const p = payments([endpoint({ used: true }), endpoint({ used: false })], async () => {
      throw new RemoteError("socket hang up");
    });
    expect(await pay(p)).toMatchObject({ status: "unknown" });
  });

  it("a known nonce taken by another transaction while the decision stayed unused is final: not paid", async () => {
    const p = payments([endpoint({ used: false, nonce: 8 }), endpoint({ used: false, nonce: 8 })], async () => {
      throw new RemoteError(`SENT_UNCERTAIN {"txHash":"${PAID_TX}","nonce":7}: timeout`);
    });
    expect(await pay(p)).toMatchObject({ status: "failed", txHash: PAID_TX });
    const pending = payments([endpoint({ used: false, nonce: 7 }), endpoint({ used: false, nonce: 7 })], async () => {
      throw new RemoteError(`SENT_UNCERTAIN {"txHash":"${PAID_TX}","nonce":7}: timeout`);
    });
    expect(await pay(pending)).toMatchObject({ status: "unknown", txHash: PAID_TX });
  });
});

describe("L2: R0 compares the spend figures' day with the chain's latest block", () => {
  it("figures read at a head before a UTC midnight the chain has passed are not today's", async () => {
    const DAY = 86_400n;
    const head = 100n;
    const c = {
      getBlock: async ({ blockNumber }: { blockNumber?: bigint }) =>
        blockNumber === head ? { hash: `0x${"aa".repeat(32)}`, timestamp: 20_000n * DAY - 5n } : { hash: `0x${"bb".repeat(32)}`, timestamp: 20_000n * DAY + 5n },
      readContract: async () => 0n,
    } as unknown as PublicClient;
    const p = new Payments({ control: { deployment: dep } as never, clients: [c, c], controlKey: key, signerAddress: key.address, signer: async () => ({ txHash: PAID_TX }) });
    const built = { head, snapshot: { ledger: { payees: [] } } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { ledger, chain } = await p.ledgerState(built as any);
    const v = checkRules({ recipient: key.address, amount: 1n, token: dep.guardedVault }, ledger, { ...chain, contextVerified: true });
    expect(v).toMatchObject({ decision: "BLOCK", code: "LEDGER_UNVERIFIED", reasons: ["spend figures are not for the current UTC day"] });
  });
});
