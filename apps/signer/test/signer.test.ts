import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, toBytes, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { call } from "@tyrell/ipc";
import type { Deployment } from "@tyrell/chain";
import { FileJournal, VaultSigner } from "../src/index.js";

const key = privateKeyToAccount(keccak256(toBytes("signer unit test key")));
const deployment = { chainId: 31337, guardedVault: "0x000000000000000000000000000000000000beef", laneRegistry: "0x000000000000000000000000000000000000dead", memoryAnchor: "0x000000000000000000000000000000000000a11c" } as unknown as Deployment;
const D = `0x${"33".repeat(16)}`;

describe("the signer's socket, status and journal", () => {
  it("M6: the socket takes the mode it is given (one OS user per process: control in a shared group)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tyrell-signer-"));
    const s = new VaultSigner({ deployment, client: {} as PublicClient, key, rpc: "http://127.0.0.1:1" });
    const server = await s.serve(join(dir, "signer.sock"), 0o660);
    try {
      expect(statSync(join(dir, "signer.sock")).mode & 0o777).toBe(0o660);
      // H1: control can ask what the signer did with a decision; one it never saw is "none"
      expect(await call(join(dir, "signer.sock"), { type: "status", decisionId: D })).toEqual({ state: "none" });
      // a refusal before anything is broadcast carries NOT_SENT
      await expect(call(join(dir, "signer.sock"), { payeeId: `0x${"1".repeat(64)}`, token: deployment.guardedVault, amount: "1", decisionId: D, controlSig: `0x${"2".repeat(130)}`, deadline: "1" })).rejects.toThrow(
        /^NOT_SENT: pay request expired/,
      );
    } finally {
      server.close();
    }
  });

  it("the journal survives a restart, in a 0600 file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tyrell-journal-"));
    const path = join(dir, "signer-journal.json");
    new FileJournal(path).put({ decisionId: D as `0x${string}`, txHash: `0x${"44".repeat(32)}`, nonce: 3, deadline: "100" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(new FileJournal(path).get(D.toUpperCase().replace("0X", "0x"))).toMatchObject({ nonce: 3, txHash: `0x${"44".repeat(32)}` });
  });
});
