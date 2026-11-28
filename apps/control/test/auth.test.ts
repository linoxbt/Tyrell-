import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, toBytes, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { Lane, signRequest } from "@tyrell/core";
import type { Deployment } from "@tyrell/chain";
import { FileNonceStore, RequestGuard, ServedLedger, Unauthorized } from "../src/auth.js";

const agent = privateKeyToAccount(keccak256(toBytes("guard-agent")));
const d = { acct: keccak256(toBytes("acct")), laneRegistry: "0x000000000000000000000000000000000000beef" } as unknown as Deployment;
/** LaneRegistry stand-in: `agent` is the active agent-lane key and nothing else is active. */
const registry = { readContract: async ({ args }: { args: [string, number] }) => args[0] === agent.address && args[1] === Lane.Agent } as unknown as PublicClient;

describe("RequestGuard (S-6)", () => {
  it("accepts the active lane key once, and refuses a replay or the wrong lane", async () => {
    const g = new RequestGuard(d, registry);
    const req = await signRequest(agent, d.acct, { type: "propose", turn: "0x01" });
    await expect(g.check(req, [Lane.Agent])).resolves.toMatchObject({ by: agent.address, lane: Lane.Agent });
    await expect(g.check(req, [Lane.Agent])).rejects.toThrow(/replayed/);
    const other = await signRequest(agent, d.acct, { type: "incident" });
    await expect(g.check(other, [Lane.Wallet])).rejects.toBeInstanceOf(Unauthorized);
  });
});

describe("RequestGuard replays (M1)", () => {
  /** A registry that answers after a delay, as a real RPC does: the window the race needs. */
  const slow = { readContract: async ({ args }: { args: [string, number] }) => (await new Promise((r) => setTimeout(r, 20)), args[0] === agent.address && args[1] === Lane.Agent) } as unknown as PublicClient;

  it("concurrent copies of one signed request: exactly one passes", async () => {
    const g = new RequestGuard(d, slow);
    const req = await signRequest(agent, d.acct, { type: "propose", turn: "0x01" });
    const r = await Promise.allSettled([g.check(req, [Lane.Agent]), g.check(req, [Lane.Agent]), g.check(req, [Lane.Agent])]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.filter((x) => x.status === "rejected").map((x) => String((x as PromiseRejectedResult).reason))).toEqual([expect.stringMatching(/replayed/), expect.stringMatching(/replayed/)]);
  });

  it("a refused request releases its nonce; an accepted one is kept across a restart, in a 0600 file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tyrell-nonces-"));
    const store = new FileNonceStore(join(dir, "ipc-nonces.json"));
    const g = new RequestGuard(d, registry, Date.now, store);
    const wrongLane = await signRequest(agent, d.acct, { type: "incident" });
    await expect(g.check(wrongLane, [Lane.Wallet])).rejects.toBeInstanceOf(Unauthorized);
    await expect(g.check(wrongLane, [Lane.Agent])).resolves.toMatchObject({ lane: Lane.Agent }); // the nonce was released
    const req = await signRequest(agent, d.acct, { type: "propose", turn: "0x02" });
    await g.check(req, [Lane.Agent]);
    expect(statSync(join(dir, "ipc-nonces.json")).mode & 0o777).toBe(0o600);
    const restarted = new RequestGuard(d, registry, Date.now, store);
    await expect(restarted.check(req, [Lane.Agent])).rejects.toThrow(/replayed/);
    await expect(restarted.check({ type: "propose" }, [Lane.Agent])).rejects.toThrow(/not signed/);
  });
});

describe("ServedLedger", () => {
  it("completes a proposal's readSet with everything served to its turn", () => {
    const s = new ServedLedger();
    s.add("t1", ["0xB", "0xa"]);
    expect(s.complete("t1", ["0xc"])).toEqual(["0xa", "0xb", "0xc"]);
    expect(s.complete("t2", ["0xc"])).toEqual(["0xc"]);
  });
});
