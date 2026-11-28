import type { Server } from "node:net";
import { existsSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  keccak256,
  recoverMessageAddress,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import type { LocalAccount } from "viem/accounts";
import { z } from "zod";
import { Lane, payRequestDigest, type Id16 } from "@tyrell/core";
import { guardedVaultAbi, laneRegistryAbi, memoryAnchorAbi, sendHttp, type Deployment } from "@tyrell/chain";
import { serve } from "@tyrell/ipc";
import { chainFor } from "@tyrell/control";

export const PayRequestSchema = z
  .object({
    payeeId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    token: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    amount: z.string().regex(/^\d{1,78}$/),
    decisionId: z.string().regex(/^0x[0-9a-f]{32}$/),
    controlSig: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
    agentId: z.string().regex(/^\d{1,78}$/).optional(),
    /** Unix seconds; the request is refused after it (see PayRequest.deadline). */
    deadline: z.string().regex(/^\d{1,20}$/),
  })
  .strict();
export type PayRequestMsg = z.infer<typeof PayRequestSchema>;

/** Control asks what the signer did with a decision (H1): settles a lost answer without guessing. */
export const StatusRequestSchema = z.object({ type: z.literal("status"), decisionId: z.string().regex(/^0x[0-9a-f]{32}$/) }).strict();
export const SignerRequestSchema = z.union([StatusRequestSchema, PayRequestSchema]);
export type SignerRequestMsg = z.infer<typeof SignerRequestSchema>;

/**
 * Answers the signer gives control, so control can tell "nothing was sent" from "maybe sent" (H1):
 *  - an error starting with NOT_SENT: refused before anything was broadcast; the decision is unpaid;
 *  - an error starting with SENT_UNCERTAIN {"txHash","nonce"}: a transaction was signed and handed to
 *    the network but the answer is not known; control settles it from the chain.
 * Any other failure (a lost connection, a crash) is treated by control as SENT_UNCERTAIN without a hash.
 */
export const NOT_SENT = "NOT_SENT";
export const SENT_UNCERTAIN = "SENT_UNCERTAIN";

/** Refused before anything was broadcast. */
export class SignerRefused extends Error {
  constructor(reason: string) {
    super(`${NOT_SENT}: ${reason}`);
  }
}

/** One payment the signer signed and handed to the network, written before it is broadcast. */
export interface SentEntry {
  decisionId: Id16;
  txHash: Hex;
  nonce: number;
  deadline: string;
  /** Fees of the original, so a cancellation can outbid it. */
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  gasPrice?: string;
  /** A same-nonce 0-value transaction sent after the deadline so the payment can no longer mine. */
  cancelTxHash?: Hex;
  /** Set once the nonce is used on-chain (by the payment or by its cancellation). */
  settled?: boolean;
}

/** Where the signer keeps what it sent. The file version survives a restart (TYRELL_HOME/signer-journal.json). */
export interface SignerJournal {
  get(decisionId: string): SentEntry | undefined;
  put(e: SentEntry): void;
  all(): SentEntry[];
}

export class MemoryJournal implements SignerJournal {
  private readonly m = new Map<string, SentEntry>();
  get(id: string) {
    return this.m.get(id.toLowerCase());
  }
  put(e: SentEntry) {
    this.m.set(e.decisionId.toLowerCase(), e);
  }
  all() {
    return [...this.m.values()];
  }
}

/** A JSON file, 0600, replaced atomically on every write. */
export class FileJournal implements SignerJournal {
  private readonly m = new Map<string, SentEntry>();
  constructor(private readonly path: string) {
    if (existsSync(path)) {
      chmodSync(path, 0o600);
      for (const e of JSON.parse(readFileSync(path, "utf8")) as SentEntry[]) this.m.set(e.decisionId.toLowerCase(), e);
    }
  }
  get(id: string) {
    return this.m.get(id.toLowerCase());
  }
  put(e: SentEntry) {
    this.m.set(e.decisionId.toLowerCase(), e);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.m.values()], null, 1), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  all() {
    return [...this.m.values()];
  }
}

export type SignerStatus = { state: "none" } | { state: "sent"; txHash: Hex; nonce: number; cancelTxHash?: Hex; settled?: boolean };

export interface VaultSignerOptions {
  deployment: Deployment;
  client: PublicClient;
  /** The vault signer key: the only key this process holds (I-12). */
  key: LocalAccount;
  rpc: string;
  /** Clock for the request deadline (tests). */
  now?: () => number;
  /** What was sent (default: in memory). The CLI uses a file so a restart keeps it. */
  journal?: SignerJournal;
  /** Seconds after a request's deadline before a still-pending payment is cancelled (default 60). */
  cancelAfter?: number;
}

/** Fees for a replacement: at least double the original's, so nodes accept it in place of the payment. */
const bump = (v: string | undefined, floor: bigint) => {
  const x = v ? BigInt(v) : 0n;
  return x * 2n + 1n > floor ? x * 2n + 1n : floor;
};

/**
 * The signer process (spec section 4). Holds only the vault signer key and calls GuardedVault.pay for
 * one thing: a request signed by the active control lane key, for a decision control has already
 * recorded on-chain (I-5), with a decision id never used before, that simulates cleanly right now,
 * before the request's deadline. It refuses everything else. Even if it is tricked, the vault still
 * pays only registered payees within caps.
 *
 * Inclusion is bounded too (H1): the transaction is signed first, the deadline checked last, then it
 * is broadcast once (no retries that could send it late), and a payment still pending a minute after
 * its deadline is replaced by a same-nonce 0-value transaction, so "unpaid" eventually becomes final.
 */
export class VaultSigner {
  private readonly wallet: WalletClient;
  /** One broadcast attempt, no retries (a retried send could land after the deadline). */
  private readonly sender: PublicClient;
  private readonly journal: SignerJournal;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: VaultSignerOptions) {
    const chain = chainFor(o.deployment.chainId, o.rpc);
    this.wallet = createWalletClient({ account: o.key, chain, transport: sendHttp(o.rpc) });
    this.sender = createPublicClient({ chain, transport: sendHttp(o.rpc, { retryCount: 0, timeout: 15_000 }) }) as PublicClient;
    this.journal = o.journal ?? new MemoryJournal();
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  get address(): Address {
    return this.o.key.address;
  }

  /** Requests run one at a time, so nonces, the journal and status answers never race. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f);
    this.queue = run.catch(() => undefined);
    return run;
  }

  handle(raw: unknown): Promise<{ txHash: Hex; nonce: number }> {
    return this.serial(() => this.pay(raw));
  }

  /** What the signer did with `decisionId`. "none" after the request's deadline means it never will. */
  status(decisionId: string): Promise<SignerStatus> {
    return this.serial(async () => {
      const e = this.journal.get(decisionId);
      if (!e) return { state: "none" } as const;
      return { state: "sent", txHash: e.txHash, nonce: e.nonce, ...(e.cancelTxHash ? { cancelTxHash: e.cancelTxHash } : {}), ...(e.settled ? { settled: true } : {}) };
    });
  }

  private async pay(raw: unknown): Promise<{ txHash: Hex; nonce: number }> {
    const parsed = PayRequestSchema.safeParse(raw);
    if (!parsed.success) throw new SignerRefused("malformed pay request");
    const r = parsed.data;
    const d = this.o.deployment;
    const c = this.o.client;
    const req = {
      chainId: d.chainId,
      vault: d.guardedVault,
      payeeId: r.payeeId as Hex,
      token: r.token as Address,
      amount: BigInt(r.amount),
      decisionId: r.decisionId as Id16,
      ...(r.agentId !== undefined ? { agentId: BigInt(r.agentId) } : {}),
      deadline: BigInt(r.deadline),
    };
    const expired = () => BigInt(Math.floor(this.now() / 1000)) > req.deadline;
    if (expired()) throw new SignerRefused("pay request expired");
    // a registered-agent deployment pays only for its own agent, and only through payForAgent
    if ((req.agentId ?? null) !== (d.agentRegistry ? (d.agentId ?? null) : null)) throw new SignerRefused("agent id does not match this deployment");

    // A decision this signer already sent is never sent again; control settles the first one.
    const prior = this.journal.get(r.decisionId);
    if (prior) throw new Error(`${SENT_UNCERTAIN} ${JSON.stringify({ txHash: prior.txHash, nonce: prior.nonce })}: decision already sent`);

    // Everything before the broadcast is a refusal: nothing has left this process yet.
    let from: Address;
    try {
      // 1. Only control may ask: the request must be signed by the active control lane key.
      from = await recoverMessageAddress({ message: { raw: payRequestDigest(req) }, signature: r.controlSig as Hex });
      const isControl = await c.readContract({ address: d.laneRegistry, abi: laneRegistryAbi, functionName: "isActiveFor", args: [from, Lane.Control] });
      if (!isControl) throw new SignerRefused(`request not signed by the active control key (got ${from})`);
      // 2. The decision is on record first (I-5, M4): a control-lane memory with this id, signed by the
      //    same control key, already anchored. A stolen control key alone cannot pay without a record.
      const [anchorSigner, lane] = await c.readContract({ address: d.memoryAnchor, abi: memoryAnchorAbi, functionName: "anchorOf", args: [req.decisionId] });
      if (/^0x0{40}$/i.test(anchorSigner)) throw new SignerRefused("no decision record is anchored for this decision id");
      if (lane !== Lane.Control || anchorSigner.toLowerCase() !== from.toLowerCase()) throw new SignerRefused("the decision record for this id is not the control key's");
      // 3. One payment per decision.
      const used = await c.readContract({ address: d.guardedVault, abi: guardedVaultAbi, functionName: "decisionUsed", args: [req.decisionId] });
      if (used) throw new SignerRefused("decision already paid on-chain");
    } catch (e) {
      throw e instanceof SignerRefused ? e : new SignerRefused(`could not check the request: ${(e as Error).message.split("\n")[0]}`);
    }

    // 4. The exact call must simulate cleanly now (the vault re-checks everything on-chain anyway).
    const agentId = req.agentId;
    const data =
      agentId !== undefined
        ? encodeFunctionData({ abi: guardedVaultAbi, functionName: "payForAgent", args: [agentId, req.payeeId, req.token, req.amount, req.decisionId] })
        : encodeFunctionData({ abi: guardedVaultAbi, functionName: "pay", args: [req.payeeId, req.token, req.amount, req.decisionId] });
    let raw2: Hex;
    let prepared: { nonce: number; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasPrice?: bigint };
    try {
      await c.call({ account: this.o.key.address, to: d.guardedVault, data });
      // 5. Sign locally: gas, nonce and fees are fixed here, so the broadcast below is one call.
      const tx = await this.wallet.prepareTransactionRequest({ account: this.o.key, to: d.guardedVault, data, chain: this.wallet.chain });
      prepared = tx as typeof prepared;
      raw2 = await this.o.key.signTransaction(tx as never);
    } catch (e) {
      throw new SignerRefused(`simulation failed: ${(e as Error).message.split("\n")[0]}`);
    }
    const txHash = keccak256(raw2);

    // 6. Re-check the deadline at the last moment: past it, nothing is broadcast (B-3, H1).
    if (expired()) throw new SignerRefused("pay request expired");
    // 7. Write-ahead: the journal knows the transaction before the network does.
    const entry: SentEntry = {
      decisionId: req.decisionId,
      txHash,
      nonce: prepared.nonce,
      deadline: req.deadline.toString(),
      ...(prepared.maxFeePerGas !== undefined ? { maxFeePerGas: prepared.maxFeePerGas.toString() } : {}),
      ...(prepared.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: prepared.maxPriorityFeePerGas.toString() } : {}),
      ...(prepared.gasPrice !== undefined ? { gasPrice: prepared.gasPrice.toString() } : {}),
    };
    this.journal.put(entry);
    try {
      await this.sender.sendRawTransaction({ serializedTransaction: raw2 });
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0]!;
      // A node that already has it is fine; anything else may or may not have left: control settles it.
      if (!/already known|known transaction/i.test(msg)) throw new Error(`${SENT_UNCERTAIN} ${JSON.stringify({ txHash, nonce: prepared.nonce })}: ${msg}`);
    }
    // Answer with the hash as soon as the transaction is broadcast; control waits for the receipt with
    // its own endpoints, so a slow block never leaves control guessing whether a payment was sent.
    return { txHash, nonce: prepared.nonce };
  }

  /**
   * The watchdog (run on a timer): marks sent payments settled once their nonce is used on-chain, and
   * replaces one still pending `cancelAfter` seconds past its deadline with a same-nonce 0-value
   * transaction to itself, so it can never mine late. Returns the decisions it cancelled.
   */
  reconcile(): Promise<Id16[]> {
    return this.serial(async () => {
      const cancelled: Id16[] = [];
      const open = this.journal.all().filter((e) => !e.settled);
      if (!open.length) return cancelled;
      const latest = await this.o.client.getTransactionCount({ address: this.o.key.address, blockTag: "latest" });
      const now = Math.floor(this.now() / 1000);
      for (const e of open) {
        if (latest > e.nonce) {
          this.journal.put({ ...e, settled: true });
          continue;
        }
        if (e.cancelTxHash || now <= Number(e.deadline) + (this.o.cancelAfter ?? 60)) continue;
        const gasPrice = await this.o.client.getGasPrice().catch(() => 1n);
        const legacy = e.gasPrice !== undefined && e.maxFeePerGas === undefined;
        const fees = legacy
          ? { gasPrice: bump(e.gasPrice, gasPrice) }
          : { maxFeePerGas: bump(e.maxFeePerGas, gasPrice * 2n), maxPriorityFeePerGas: bump(e.maxPriorityFeePerGas, 1n) };
        try {
          const tx = await this.wallet.prepareTransactionRequest({ account: this.o.key, to: this.o.key.address, value: 0n, nonce: e.nonce, gas: 21_000n, ...fees, chain: this.wallet.chain } as never);
          const signed = await this.o.key.signTransaction(tx as never);
          this.journal.put({ ...e, cancelTxHash: keccak256(signed) });
          await this.sender.sendRawTransaction({ serializedTransaction: signed });
          cancelled.push(e.decisionId);
        } catch {
          /* tried once; the next run sees whether the nonce moved */
        }
      }
      return cancelled;
    });
  }

  /** Serves pay and status requests on a Unix socket (mode: see TYRELL_SIGNER_SOCKET_MODE). */
  serve(path: string, mode = 0o600): Promise<Server> {
    return serve<SignerRequestMsg>(path, (m) => ("type" in m ? this.status(m.decisionId) : this.handle(m)), SignerRequestSchema as never, mode);
  }
}
