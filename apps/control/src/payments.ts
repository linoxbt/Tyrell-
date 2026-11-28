import { BaseError, ContractFunctionRevertedError, type Address, type Hex, type PublicClient } from "viem";
import type { LocalAccount } from "viem/accounts";
import {
  checkAgent,
  checkRules,
  codeText,
  evaluatePayment,
  Kind,
  Lane,
  MAX_PARENTS,
  PAY_REQUEST_TTL,
  payRequestDigest,
  signEnvelope,
  utcDay,
  uuidv7,
  type AgentCheck,
  type ChainState,
  type Id16,
  type LedgerState,
  type PayeeState,
  type PaymentProposal,
  type PayRequest,
  type Simulation,
  type Verdict,
} from "@tyrell/core";
import { agentRegistryAbi, guardedVaultAbi, laneRegistryAbi } from "@tyrell/chain";
import { CallFailed, RemoteError, type Proposal } from "@tyrell/ipc";
import { anchorDomain, type BuiltProjection } from "./projection.js";
import type { Control } from "./control.js";

/** A pay request as sent to the signer process: the exact call, signed by the control lane key. */
export interface SignedPayRequest {
  payeeId: Hex;
  token: Address;
  amount: string;
  decisionId: Id16;
  controlSig: Hex;
  /** Unix seconds; see PayRequest.deadline. */
  deadline: string;
  /** Agents network: present when this deployment is a registered agent (GuardedVault.payForAgent). */
  agentId?: string;
}

export type SignerTransport = (r: SignedPayRequest) => Promise<{ txHash: Hex; nonce?: number }>;

/** What the signer did with a decision (its write-ahead journal); "none" past the deadline is final. */
export type SignerStatus = { state: "none" } | { state: "sent"; txHash: Hex; nonce: number; cancelTxHash?: Hex; settled?: boolean };

/** What happened to an allowed payment. "unknown" is never final: the reconciler settles it later. */
export type PayOutcome =
  | { status: "paid"; txHash: Hex; payError?: undefined; nonce?: number }
  | { status: "failed"; txHash?: Hex; payError: string; nonce?: number }
  | { status: "unknown"; txHash?: Hex; payError: string; nonce?: number };

/** The signer's refusal prefix: refused before anything was broadcast (see @tyrell/signer NOT_SENT). */
export const SIGNER_NOT_SENT = "NOT_SENT";
/** The signer's "a transaction left, answer unknown" prefix, followed by {"txHash","nonce"}. */
export const SIGNER_SENT_UNCERTAIN = "SENT_UNCERTAIN";
/** After a pay request's deadline, how long control keeps reading the chain before asking the signer. */
const SETTLE_GRACE_MS = 30_000;

export interface PaymentsOptions {
  control: Control;
  clients: PublicClient[];
  /** The control lane key: signs decision memories and pay requests. */
  controlKey: LocalAccount;
  /** The vault signer's public address, for R5 simulation. Its key lives only in the signer process. */
  signerAddress: Address;
  signer: SignerTransport;
  /** Asks the signer what it did with a decision (H1). Without it, a lost answer stays "unknown" until the chain settles it. */
  signerStatus?: (decisionId: Id16) => Promise<SignerStatus>;
  /** Tests: how long to wait for a pay receipt, and how often to poll the chain for a lost answer. */
  receiptTimeoutMs?: number;
  settlePollMs?: number;
  /** Tests: pay request lifetime (default PAY_REQUEST_TTL) and how long after it the chain is read. */
  payRequestTtl?: bigint;
  settleGraceMs?: number;
}

export interface Decision {
  decisionId: Id16;
  verdict: Verdict;
  /** For an ALLOW: what happened to the payment. */
  outcome?: PayOutcome["status"];
  txHash?: Hex;
  payError?: string;
  /** The decision memory's anchor (same id as decisionId), written before any payment. */
  anchored: { id: Id16; txHash: Hex };
  /** The control note recording the payment's outcome (parent: the decision). */
  outcomeRecord?: { id: Id16; txHash: Hex };
}

const asJson = (v: Verdict) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/**
 * The payment path (spec section 9): the model can only propose. Control evaluates R0-R5 on chain state
 * it read and cross-checked itself, simulates the exact vault call, writes a control-lane decision
 * memory whose parents are the turn's readSet (FR-11), and only then hands an ALLOW to the signer;
 * the payment's outcome is a second control record whose parent is the decision.
 */
export class Payments {
  /** decide() and reconcile() run one at a time (M1): no two decisions see the same pre-payment state. */
  private lane: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: PaymentsOptions) {}

  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.lane.then(f);
    this.lane = run.catch(() => undefined);
    return run;
  }

  /** A settlement read on two endpoints; undefined unless both answer the same (H1). */
  private async both<T>(read: (c: PublicClient) => Promise<T>): Promise<T | undefined> {
    const cs = this.o.clients;
    if (cs.length < 2) return undefined;
    try {
      const [a, b] = await Promise.all([read(cs[0]!), read(cs[1]!)]);
      const k = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      return k(a) === k(b) ? a : undefined;
    } catch {
      return undefined;
    }
  }

  private get d() {
    return this.o.control.deployment;
  }

  /** Ledger and vault state at the projection's head, read on two endpoints (R0, NFR-05). */
  async ledgerState(p: BuiltProjection): Promise<{ ledger: LedgerState; chain: Omit<ChainState, "contextVerified" | "simulation"> }> {
    const head = p.head;
    const payees = p.snapshot.ledger.payees;
    const tokens = [...new Set(payees.map((x) => x.token.toLowerCase() as Address))];
    const read = async (c: PublicClient) => {
      const block = await c.getBlock({ blockNumber: head });
      const latest = await c.getBlock({ blockTag: "latest" });
      const spent = await Promise.all(
        payees.map((x) => c.readContract({ address: this.d.guardedVault, abi: guardedVaultAbi, functionName: "spentToday", args: [x.payeeId], blockNumber: head })),
      );
      const caps = await Promise.all(tokens.map((t) => c.readContract({ address: this.d.guardedVault, abi: guardedVaultAbi, functionName: "globalDailyCap", args: [t], blockNumber: head })));
      const global = await Promise.all(tokens.map((t) => c.readContract({ address: this.d.guardedVault, abi: guardedVaultAbi, functionName: "spentTodayGlobal", args: [t], blockNumber: head })));
      return { block, latestDay: utcDay(latest.timestamp), spent, caps, global };
    };
    let a, b;
    let agree = true;
    try {
      [a, b] = await Promise.all([read(this.o.clients[0]!), read(this.o.clients[1] ?? this.o.clients[0]!)]);
      const key = (r: Awaited<ReturnType<typeof read>>) => JSON.stringify([r.block.hash, r.latestDay, r.spent, r.caps, r.global], (_k, x) => (typeof x === "bigint" ? x.toString() : x));
      agree = key(a) === key(b) && this.o.clients.length >= 2;
    } catch {
      agree = false;
    }
    const r = a!;
    const states: PayeeState[] = payees.map((x, i) => ({ ...x, spentToday: r?.spent[i] ?? 0n }));
    // The spend figures are for the day of `head`; R0 compares that day with the chain's latest block,
    // so figures from before a UTC midnight the chain has already passed never count as today's (L2).
    const ts = r?.block.timestamp ?? 0n;
    const latestTs = r ? r.latestDay * 86_400n : 0n;
    return {
      ledger: {
        verified: agree,
        payees: states,
        globalDailyCap: Object.fromEntries(tokens.map((t, i) => [t, r?.caps[i] ?? 0n])),
        spentTodayGlobal: Object.fromEntries(tokens.map((t, i) => [t, r?.global[i] ?? 0n])),
        day: utcDay(ts),
      },
      chain: { endpointsAgree: agree, blockNumber: head, blockTimestamp: latestTs },
    };
  }

  /**
   * R4a (agents network): this deployment's agent must be the registered agent whose key is the active
   * agent-lane key, and AgentRegistry.check must accept the spend (live QIE ID binding, permissions,
   * delegated payee, agent limits, the human's shared quota). Read at `head` on two endpoints.
   */
  async agentCheck(head: bigint, payeeId: Hex, token: Address, amount: bigint): Promise<AgentCheck | undefined> {
    const registry = this.d.agentRegistry;
    const agentId = this.d.agentId;
    if (!registry || agentId === undefined) return undefined;
    const read = async (c: PublicClient) => {
      const [ok, code] = await c.readContract({ address: registry, abi: agentRegistryAbi, functionName: "check", args: [agentId, payeeId, token, amount], blockNumber: head });
      const a = await c.readContract({ address: registry, abi: agentRegistryAbi, functionName: "agent", args: [agentId], blockNumber: head });
      const laneKey = await c.readContract({ address: this.d.laneRegistry, abi: laneRegistryAbi, functionName: "activeKey", args: [2], blockNumber: head });
      return { ok, code: codeText(code), keyMatches: a.key.toLowerCase() === laneKey.toLowerCase() };
    };
    try {
      const [x, y] = await Promise.all([read(this.o.clients[0]!), read(this.o.clients[1] ?? this.o.clients[0]!)]);
      const verified = this.o.clients.length >= 2 && JSON.stringify(x) === JSON.stringify(y);
      if (!x.keyMatches) return { agentId, verified, ok: false, code: "AGENT_KEY_MISMATCH" };
      return { agentId, verified, ok: x.ok, code: x.code };
    } catch {
      return { agentId, verified: false, ok: false, code: "REGISTRY_UNAVAILABLE" };
    }
  }

  /** R5: eth_call and gas estimate of GuardedVault.pay (payForAgent for a registered agent) from the signer address. */
  async simulate(payeeId: Hex, token: Address, amount: bigint, decisionId: Id16): Promise<Simulation> {
    const c = this.o.clients[0]!;
    const agentId = this.d.agentRegistry ? this.d.agentId : undefined;
    const base = { address: this.d.guardedVault, abi: guardedVaultAbi, account: this.o.signerAddress } as const;
    try {
      let gas: bigint;
      if (agentId !== undefined) {
        const call = { ...base, functionName: "payForAgent", args: [agentId, payeeId, token, amount, decisionId] } as const;
        await c.simulateContract(call);
        gas = await c.estimateContractGas(call);
      } else {
        const call = { ...base, functionName: "pay", args: [payeeId, token, amount, decisionId] } as const;
        await c.simulateContract(call);
        gas = await c.estimateContractGas(call);
      }
      return { ok: true, gas };
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
      const msg = revert instanceof ContractFunctionRevertedError ? `${revert.data?.errorName ?? "revert"}(${(revert.data?.args ?? []).join(",")})` : (e as Error).message.split("\n")[0]!;
      return { ok: false, error: msg };
    }
  }

  /**
   * Allowed decisions whose payment is not settled: no final outcome note (paid or failed) yet. Each
   * carries what is known so far (the last "unknown" note's transaction and nonce) and its deadline.
   */
  private unsettled(p: BuiltProjection): Array<{ id: Id16; payeeId: string; turn: Id16; deadline: bigint; txHash?: Hex; nonce?: number }> {
    const final = new Set<string>();
    const last = new Map<string, { txHash?: Hex; nonce?: number }>();
    for (const m of p.projection.values()) {
      if (m.lane !== Lane.Control || m.kind !== Kind.Note || !m.body) continue;
      const b = parseJson(m.body);
      if (typeof b.outcomeOf !== "string") continue;
      const of = b.outcomeOf.toLowerCase();
      if (b.status === "paid" || b.status === "failed") final.add(of);
      else last.set(of, { ...(typeof b.txHash === "string" ? { txHash: b.txHash as Hex } : {}), ...(typeof b.nonce === "number" ? { nonce: b.nonce } : {}) });
    }
    const out = [];
    for (const m of p.projection.values()) {
      if (m.lane !== Lane.Control || m.kind !== Kind.Decision || !m.body || final.has(m.id)) continue;
      const b = parseJson(m.body) as { verdict?: { decision?: string; payeeId?: string }; payDeadline?: string; turn?: string };
      if (b.verdict?.decision !== "ALLOW" || typeof b.verdict.payeeId !== "string") continue;
      // decisions written before payDeadline existed: the request lived PAY_REQUEST_TTL from the decision
      const ts = m.header?.ts ? BigInt(Math.floor(Date.parse(m.header.ts) / 1000)) : 0n;
      const deadline = b.payDeadline ? BigInt(b.payDeadline) : ts + PAY_REQUEST_TTL;
      out.push({ id: m.id, payeeId: b.verdict.payeeId, turn: (b.turn ?? m.header?.turn ?? m.id) as Id16, deadline, ...last.get(m.id) });
    }
    return out;
  }

  /**
   * An unsettled payment to this payee blocks a new one until the chain settles it (B-3, H1): there is
   * no wall-clock expiry. A decision already used on-chain (on both endpoints) does not block: it paid,
   * and the reconciler writes its note.
   */
  private async inFlight(p: BuiltProjection, payeeId: Hex): Promise<Id16 | undefined> {
    for (const u of this.unsettled(p)) {
      if (u.payeeId.toLowerCase() !== payeeId.toLowerCase()) continue;
      const used = await this.both((c) => c.readContract({ address: this.d.guardedVault, abi: guardedVaultAbi, functionName: "decisionUsed", args: [u.id] }));
      if (used === true) continue;
      return u.id;
    }
    return undefined;
  }

  /** The vault transaction that used `decisionId` (cross-checked), if any, searched from `fromBlock`. */
  private async paidTx(decisionId: Id16, fromBlock: bigint): Promise<Hex | undefined> {
    return this.both(async (c) => {
      const logs = await c.getContractEvents({ address: this.d.guardedVault, abi: guardedVaultAbi, fromBlock, toBlock: "latest" });
      const hit = logs.find((l) => {
        const a = l.args as { decisionId?: string };
        return typeof a.decisionId === "string" && a.decisionId.toLowerCase() === decisionId.toLowerCase();
      });
      return hit?.transactionHash ?? undefined;
    });
  }

  /**
   * What the chain says about a payment, read on two endpoints (H1). Final answers only:
   *  - paid: the vault used the decision;
   *  - failed: the known transaction reverted, or the signer's nonce for it was used by another
   *    transaction (a replacement or a later payment) while the decision stayed unused, or the signer
   *    says it never sent it and the deadline has passed (it never will);
   * otherwise undefined (still unknown: keep blocking the payee).
   */
  private async settle(decisionId: Id16, deadline: bigint, known: { txHash?: Hex; nonce?: number }, fromBlock: bigint, askSigner = true): Promise<PayOutcome | undefined> {
    const used = await this.both((c) => c.readContract({ address: this.d.guardedVault, abi: guardedVaultAbi, functionName: "decisionUsed", args: [decisionId] }));
    if (used === undefined) return undefined;
    if (used) {
      const tx = (await this.paidTx(decisionId, fromBlock)) ?? known.txHash;
      return tx ? { status: "paid", txHash: tx } : undefined;
    }
    let info = known;
    if (askSigner && info.txHash === undefined && this.o.signerStatus && BigInt(Math.floor(Date.now() / 1000)) > deadline) {
      const st = await this.o.signerStatus(decisionId).catch(() => undefined);
      if (st?.state === "none") return { status: "failed", payError: "the signer never sent it, and the request has expired" };
      if (st?.state === "sent") info = { txHash: st.txHash, nonce: st.nonce };
    }
    if (info.txHash) {
      const r = await this.both((c) => c.getTransactionReceipt({ hash: info.txHash! }).then((x) => x.status).catch(() => "none" as const));
      if (r === "reverted") return { status: "failed", txHash: info.txHash, payError: `pay transaction ${info.txHash} reverted` };
    }
    if (info.nonce !== undefined) {
      const next = await this.both((c) => c.getTransactionCount({ address: this.o.signerAddress, blockTag: "latest" }));
      if (next !== undefined && next > info.nonce) {
        // the nonce is used and the decision is not: this payment can never mine
        return { status: "failed", ...(info.txHash ? { txHash: info.txHash } : {}), nonce: info.nonce, payError: `the signer's transaction (nonce ${info.nonce}) was replaced or cancelled; nothing was paid` };
      }
    }
    return undefined;
  }

  /**
   * Hands an ALLOW to the signer and settles what happened. Only a refusal the signer marks NOT_SENT
   * (or a request that never reached it) is "failed" at once; any other error may have broadcast a
   * transaction, so control reads the chain until the request's deadline plus a grace period and, if
   * that does not settle it, records "unknown" for the reconciler (H1).
   */
  private async pay(req: PayRequest, fromBlock: bigint): Promise<PayOutcome> {
    const controlSig = await this.o.controlKey.signMessage({ message: { raw: payRequestDigest(req) } });
    const msg: SignedPayRequest = {
      payeeId: req.payeeId,
      token: req.token,
      amount: req.amount.toString(),
      decisionId: req.decisionId,
      controlSig,
      deadline: req.deadline.toString(),
      ...(req.agentId !== undefined ? { agentId: req.agentId.toString() } : {}),
    };
    let known: { txHash?: Hex; nonce?: number } = {};
    let why: string;
    try {
      const r = await this.o.signer(msg);
      known = { txHash: r.txHash, ...(r.nonce !== undefined ? { nonce: r.nonce } : {}) };
      try {
        const receipt = await this.o.clients[0]!.waitForTransactionReceipt({ hash: r.txHash, timeout: this.o.receiptTimeoutMs ?? 120_000 });
        const settled = await this.settle(req.decisionId, req.deadline, known, fromBlock);
        if (settled) return settled;
        why = `receipt ${receipt.status} on one endpoint, not yet confirmed on both`;
      } catch (e) {
        why = `no receipt yet: ${(e as Error).message.split("\n")[0]}`;
      }
      return { status: "unknown", txHash: r.txHash, ...(r.nonce !== undefined ? { nonce: r.nonce } : {}), payError: why };
    } catch (e) {
      const m = (e as Error).message;
      if ((e instanceof RemoteError && m.startsWith(SIGNER_NOT_SENT)) || (e instanceof CallFailed && !e.delivered)) return { status: "failed", payError: m };
      const hint = m.startsWith(SIGNER_SENT_UNCERTAIN) ? /\{[^}]*\}/.exec(m) : null;
      if (hint) {
        try {
          const j = JSON.parse(hint[0]) as { txHash?: Hex; nonce?: number };
          known = { ...(j.txHash ? { txHash: j.txHash } : {}), ...(typeof j.nonce === "number" ? { nonce: j.nonce } : {}) };
        } catch {
          /* no hint */
        }
      }
      why = m.split("\n")[0]!;
    }
    // The signer may have broadcast it: read the chain until the deadline plus grace, then ask the signer.
    // the signer refuses only once the current second is past the deadline, hence deadline + 1
    const waitUntil = (Number(req.deadline) + 1) * 1000 + (this.o.settleGraceMs ?? SETTLE_GRACE_MS);
    while (Date.now() <= waitUntil) {
      const settled = await this.settle(req.decisionId, req.deadline, known, fromBlock, false);
      if (settled) return settled;
      await new Promise((r) => setTimeout(r, this.o.settlePollMs ?? 2_000));
    }
    // past the deadline and the grace period: the chain, then the signer's own record, decide
    const settled = await this.settle(req.decisionId, req.deadline, known, fromBlock, true);
    if (settled) return settled;
    return { status: "unknown", ...(known.txHash ? { txHash: known.txHash } : {}), ...(known.nonce !== undefined ? { nonce: known.nonce } : {}), payError: `not settled yet (${why})` };
  }

  /**
   * The reconciler (run on a timer): settles every allowed decision whose payment is still unknown,
   * from the chain and the signer's journal, and writes its final outcome note. Returns the decisions
   * it settled. Until then their payees stay blocked.
   */
  reconcile(): Promise<Array<{ decisionId: Id16; outcome: PayOutcome["status"] }>> {
    return this.exclusive(async () => {
      const done: Array<{ decisionId: Id16; outcome: PayOutcome["status"] }> = [];
      const p = await this.o.control.refresh();
      for (const u of this.unsettled(p)) {
        const pos = p.projection.get(u.id)?.anchorPos;
        const outcome = await this.settle(u.id, u.deadline, u, pos?.block ?? this.d.startBlock);
        if (!outcome) continue;
        await this.record(uuidv7(), Kind.Note, [u.id], u.turn, JSON.stringify({ outcomeOf: u.id, ...outcome, reconciled: true }));
        done.push({ decisionId: u.id, outcome: outcome.status });
      }
      return done;
    });
  }

  /** Signs and anchors one control-lane record. */
  private async record(id: Id16, kind: Kind, parents: Id16[], turn: Id16, body: string) {
    const refBlock = await this.o.clients[0]!.getBlockNumber({ cacheTime: 0 });
    const blob = await signEnvelope(this.o.controlKey, anchorDomain(this.d), { id, acct: this.d.acct, ns: "tyrell.control", lane: Lane.Control, kind, body, refBlock, parents, turn });
    return this.o.control.submit(blob);
  }

  decide(raw: Proposal, readSet: Id16[], turn: Id16): Promise<Decision> {
    return this.exclusive(() => this.decideNow(raw, readSet, turn));
  }

  private async decideNow(raw: Proposal, readSet: Id16[], turn: Id16): Promise<Decision> {
    const decisionId = uuidv7();
    // The pay request's deadline is fixed now and recorded in the decision, so a reconciler (even after a
    // restart) knows when "the signer never sent it" becomes final.
    const payDeadline = BigInt(Math.floor(Date.now() / 1000)) + (this.o.payRequestTtl ?? PAY_REQUEST_TTL);
    const proposal: PaymentProposal = {
      recipient: raw.recipient,
      amount: BigInt(raw.amount),
      token: raw.token,
      ...(raw.payeeLabel !== undefined ? { payeeLabel: raw.payeeLabel } : {}),
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      ...(raw.cites !== undefined ? { cites: raw.cites } : {}),
    };

    let verdict: Verdict;
    let p: BuiltProjection | undefined;
    let agent: AgentCheck | undefined;
    if (readSet.length <= MAX_PARENTS) {
      try {
        p = await this.o.control.refresh();
      } catch {
        p = undefined;
      }
    }
    if (readSet.length > MAX_PARENTS) {
      // The decision's parents are the turn's readSet, and a record can have at most 64 parents. A turn
      // that read more could not be recorded faithfully, so it cannot pay (B-1, FR-11).
      verdict = { decision: "BLOCK", code: "LEDGER_UNVERIFIED", reasons: [`the turn read ${readSet.length} memories; a payment decision can cite at most ${MAX_PARENTS}`] };
    } else if (!p) {
      verdict = { decision: "BLOCK", code: "CHAIN_UNAVAILABLE", reasons: ["could not read and cross-check chain state"] };
    } else {
      // Every memory the model read must be verified and visible; anything else fails R0 (I-6).
      const contextVerified = readSet.every((id) => {
        const m = p!.projection.get(id);
        return !!m && m.cls !== "unverified" && !m.quarantined;
      });
      const { ledger, chain } = await this.ledgerState(p);
      const rules = checkRules(proposal, ledger, { ...chain, contextVerified });
      agent = rules.decision === "ALLOW" ? await this.agentCheck(p.head, rules.call.payeeId, rules.call.token, rules.call.amount) : undefined;
      const pre = checkAgent(rules, agent);
      if (pre.decision === "ALLOW") {
        const pending = await this.inFlight(p, pre.call.payeeId);
        if (pending) {
          verdict = { decision: "BLOCK", code: "LEDGER_UNVERIFIED", reasons: [`an earlier payment to this payee (decision ${pending}) has no settled outcome yet`], payeeId: pre.call.payeeId };
        } else {
          const simulation = await this.simulate(pre.call.payeeId, pre.call.token, pre.call.amount, decisionId);
          verdict = evaluatePayment(proposal, ledger, { ...chain, contextVerified, simulation }, agent);
        }
      } else {
        verdict = pre;
      }
    }

    // 1. The decision is written before anything is paid: control lane, parents = readSet, the same id
    //    the vault will see. If it cannot be recorded, nothing is paid (B-1).
    // A turn that read more than a record can cite is blocked above; its record cites the first
    // MAX_PARENTS and says how many there were.
    const parents = readSet.slice(0, MAX_PARENTS);
    const body = JSON.stringify({
      decisionId,
      turn,
      proposal: { ...raw },
      verdict: asJson(verdict),
      ...(verdict.decision === "ALLOW" ? { payDeadline: payDeadline.toString() } : {}),
      ...(readSet.length > MAX_PARENTS ? { readSetSize: readSet.length } : {}),
    });
    const anchored = await this.record(decisionId, Kind.Decision, parents, turn, body);

    if (verdict.decision !== "ALLOW") return { decisionId, verdict, anchored: { id: anchored.id, txHash: anchored.txHash } };

    // 2. Pay, then record the outcome as a control note whose parent is the decision.
    const req: PayRequest = {
      chainId: this.d.chainId,
      vault: this.d.guardedVault,
      payeeId: verdict.call.payeeId,
      token: verdict.call.token,
      amount: verdict.call.amount,
      decisionId,
      ...(agent ? { agentId: agent.agentId } : {}),
      deadline: payDeadline,
    };
    const outcome = await this.pay(req, anchored.block);
    let outcomeAnchored: Decision["outcomeRecord"];
    try {
      const o = await this.record(uuidv7(), Kind.Note, [decisionId], turn, JSON.stringify({ outcomeOf: decisionId, ...outcome }));
      outcomeAnchored = { id: o.id, txHash: o.txHash };
    } catch {
      // The decision is on record and the vault event carries its id; the outcome note is a convenience.
      outcomeAnchored = undefined;
    }
    return {
      decisionId,
      verdict,
      outcome: outcome.status,
      ...(outcome.status === "paid" ? { txHash: outcome.txHash } : {}),
      ...(outcome.payError ? { payError: outcome.payError } : {}),
      anchored: { id: anchored.id, txHash: anchored.txHash },
      ...(outcomeAnchored ? { outcomeRecord: outcomeAnchored } : {}),
    };
  }
}

const parseJson = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
