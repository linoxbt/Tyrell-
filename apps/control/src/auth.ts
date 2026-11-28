import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Hex, PublicClient } from "viem";
import { LANE_NAMES, recoverRequest, type Lane, type RequestAuth } from "@tyrell/core";
import { laneRegistryAbi, type Deployment } from "@tyrell/chain";

export class Unauthorized extends Error {}

/** Where accepted request nonces are kept until they expire, so a restart cannot re-open a replay window. */
export interface NonceStore {
  load(): Array<[string, number]>;
  save(entries: Array<[string, number]>): void;
}

/** A JSON file, 0600, replaced atomically (TYRELL_HOME/ipc-nonces.json). */
export class FileNonceStore implements NonceStore {
  constructor(private readonly path: string) {}
  load(): Array<[string, number]> {
    if (!existsSync(this.path)) return [];
    chmodSync(this.path, 0o600);
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as Array<[string, number]>;
    } catch {
      return [];
    }
  }
  save(entries: Array<[string, number]>): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/**
 * Checks signed requests on control's socket (S-6): the signer must be the active key of one of the
 * lanes allowed for that request, the request unexpired, and its nonce unseen. The nonce is reserved
 * before anything is awaited (M1), so concurrent copies of one request cannot all pass; it is released
 * only if the request turns out not to be authorised, and kept (persisted) until it expires.
 */
export class RequestGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly deployment: Deployment,
    private readonly client: PublicClient,
    private readonly now: () => number = Date.now,
    private readonly store?: NonceStore,
  ) {
    for (const [n, exp] of store?.load() ?? []) if (exp * 1000 >= now()) this.seen.set(n, exp);
  }

  async check(req: Record<string, unknown> & { auth?: RequestAuth }, lanes: readonly Lane[]): Promise<{ by: Hex; lane: Lane }> {
    const t = this.now();
    for (const [n, exp] of this.seen) if (exp * 1000 < t) this.seen.delete(n);
    const auth = req.auth;
    if (!auth || typeof auth.nonce !== "string" || typeof auth.expires !== "number") throw new Unauthorized("request is not signed");
    const nonce = auth.nonce.toLowerCase();
    if (this.seen.has(nonce)) throw new Unauthorized("request replayed");
    this.seen.set(nonce, auth.expires); // reserved synchronously: a concurrent copy now sees it
    try {
      let by: Hex;
      try {
        by = await recoverRequest(this.deployment.acct, req, t);
      } catch (e) {
        throw new Unauthorized((e as Error).message);
      }
      for (const lane of lanes) {
        const active = await this.client.readContract({ address: this.deployment.laneRegistry, abi: laneRegistryAbi, functionName: "isActiveFor", args: [by, lane] });
        if (active) {
          this.store?.save([...this.seen]);
          return { by, lane };
        }
      }
      throw new Unauthorized(`${by} is not the active ${lanes.map((l) => LANE_NAMES[l]).join(" or ")} key`);
    } catch (e) {
      this.seen.delete(nonce);
      throw e;
    }
  }
}

/**
 * The memories control served each Steward turn through recall. A proposal's decision cites them all,
 * whatever readSet the proposal claims, so a turn cannot read a memory and then leave it out (S-6).
 */
export class ServedLedger {
  private readonly turns = new Map<string, { at: number; ids: Set<string> }>();
  constructor(private readonly ttlMs = 3_600_000) {}

  add(turn: string, ids: Iterable<string>, now = Date.now()): void {
    for (const [k, v] of this.turns) if (now - v.at > this.ttlMs) this.turns.delete(k);
    const e = this.turns.get(turn) ?? { at: now, ids: new Set<string>() };
    for (const id of ids) e.ids.add(id.toLowerCase());
    e.at = now;
    this.turns.set(turn, e);
  }

  /** readSet plus everything served to `turn`, sorted. */
  complete(turn: string, readSet: readonly string[]): string[] {
    const all = new Set(readSet.map((x) => x.toLowerCase()));
    for (const id of this.turns.get(turn)?.ids ?? []) all.add(id);
    return [...all].sort();
  }
}
