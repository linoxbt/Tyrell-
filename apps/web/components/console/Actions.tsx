"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { createPublicClient, createWalletClient, custom, isAddress, parseEther, type Address } from "viem";
import { noFillTransaction } from "@/components/wallet/OwnerPanel";
import { service, type Balance } from "@/lib/account";
import { chainName, errText, useWallet } from "@/lib/wallet";
import { short, type ViewDocument } from "@/lib/view";

/*
 * What the owner can do from the console on a hosted account (the Tyrell service holds its working keys):
 * tell Tyrell an instruction, ask the agent, add or remove payees, quarantine and release, and keep the gas
 * addresses funded. Every action goes through this site's /api/service routes for the signed-in wallet.
 * Without a hosted account (the recorded run, a linked self-hosted Tyrell) none of this renders.
 */

export interface ConsoleActions {
  account: string;
  chainId: number;
  /** Read the view again (after an action changed it). */
  reload: () => void;
  balance?: Balance;
  balanceError?: string;
  refreshBalance: () => void;
}

const Ctx = createContext<ConsoleActions | undefined>(undefined);
export const useConsoleActions = () => useContext(Ctx);

export function ActionsProvider({ account, chainId, reload, children }: { account: string; chainId: number; reload: () => void; children: React.ReactNode }) {
  const [balance, setBalance] = useState<Balance>();
  const [balanceError, setBalanceError] = useState<string>();
  const [n, setN] = useState(0);
  const refreshBalance = useCallback(() => setN((x) => x + 1), []);
  useEffect(() => {
    let alive = true;
    const get = () =>
      service<Balance>(`accounts/${account}/balance`)
        .then((b) => alive && (setBalance(b), setBalanceError(undefined)))
        .catch((e: Error) => alive && setBalanceError(e.message));
    void get();
    const t = setInterval(get, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [account, n]);
  const value = useMemo(() => ({ account, chainId, reload, balance, balanceError, refreshBalance }), [account, chainId, reload, balance, balanceError, refreshBalance]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// ---- shared bits, in the console's own vocabulary

const field = "mt-1 w-full rounded-md border border-line bg-white px-2.5 py-1.5 text-sm text-ink outline-none focus:border-brand";
const small = "rounded-md border border-brand/40 px-2.5 py-1 text-xs text-brand transition-colors hover:bg-brand-50 disabled:opacity-60";
const smallDanger = "rounded-md border border-rose/40 px-2.5 py-1 text-xs text-rose transition-colors hover:bg-[#ffe9ed] disabled:opacity-60";
const primary = "rounded-lg bg-brand px-4 py-2 text-[14px] font-medium text-white transition-colors hover:bg-brand-deep disabled:opacity-60";

function Box({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-white p-5">
      <h3 className="mb-3 mono text-[12px] uppercase tracking-wider text-muted">{title}</h3>
      {children}
    </section>
  );
}

const Err = ({ children }: { children: React.ReactNode }) => <p className="mt-3 whitespace-pre-line rounded-lg bg-[#ffe9ed] px-3 py-2 text-[13px] text-rose">{children}</p>;
const Ok = ({ children }: { children: React.ReactNode }) => <p className="mt-3 rounded-lg bg-[#e6f7f0] px-3 py-2 text-[13px] text-band-green">{children}</p>;

/** One request with pending / ok / error state; nothing claims success before the service says so. */
function useRun() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const run = async (f: () => Promise<string | void>) => {
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const m = await f();
      if (m) setOk(m);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, ok, run, setOk };
}

// ---- Decisions tab: ask the agent, tell Tyrell

interface StewardDecision {
  id?: string;
  decisionId?: string;
  verdict?: { decision?: string; code?: string };
  outcome?: string;
}

export function DecisionActions({ open }: { open: (kind: "decision", id: string) => void }) {
  const a = useConsoleActions();
  const ask = useRun();
  const tell = useRun();
  const [message, setMessage] = useState("");
  const [text, setText] = useState("");
  const [reply, setReply] = useState<{ reply: string; decisions: StewardDecision[] }>();
  if (!a) return null;
  return (
    <div className="mb-5 grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
      <Box title="Ask your agent">
        <p className="text-[13px] leading-relaxed text-body">Your agent reads what you told Tyrell, decides, and proposes a payment. Tyrell checks it against your payees and caps before anything is paid.</p>
        <label className="mt-3 block text-[13px] text-body">
          Message
          <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} placeholder="Pay this month's rent" className={field} aria-label="Message for your agent" />
        </label>
        <button
          disabled={ask.busy || !message.trim()}
          onClick={() =>
            ask.run(async () => {
              setReply(undefined);
              const r = await service<{ reply?: string; decisions?: StewardDecision[] }>(`accounts/${a.account}/steward`, "POST", { message: message.trim() });
              setReply({ reply: String(r.reply ?? ""), decisions: Array.isArray(r.decisions) ? r.decisions : [] });
              a.reload();
              a.refreshBalance();
            })
          }
          className={`${primary} mt-3`}
        >
          {ask.busy ? "Your agent is thinking…" : "Ask"}
        </button>
        {ask.err && <Err>{ask.err}</Err>}
        {reply && (
          <div className="mt-4 border-t border-line pt-3 text-[13px]">
            {reply.reply && <p className="whitespace-pre-wrap text-ink">{reply.reply}</p>}
            {reply.decisions.length > 0 ? (
              <ul className="mt-2 space-y-1.5">
                {reply.decisions.map((d, i) => {
                  const id = d.id ?? d.decisionId;
                  const allow = d.verdict?.decision === "ALLOW";
                  return (
                    <li key={id ?? i} className="flex flex-wrap items-center gap-2">
                      <span className={`mono rounded-full px-2.5 py-0.5 text-[11px] font-medium ${allow ? "bg-[#e6f7f0] text-band-green" : "bg-[#ffe9ed] text-rose"}`}>
                        {d.verdict?.decision} {d.verdict?.code}
                      </span>
                      {d.outcome && <span className="text-muted">{d.outcome}</span>}
                      {id && (
                        <button onClick={() => open("decision", id)} className="ml-auto rounded text-brand hover:underline">
                          Open decision →
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-2 text-muted">No payment was proposed.</p>
            )}
          </div>
        )}
      </Box>
      <Box title="Tell Tyrell">
        <p className="text-[13px] leading-relaxed text-body">Record an instruction as your own statement. It is signed with your user key and anchored on-chain, so the agent can tell it apart from anything that arrives from outside.</p>
        <label className="mt-3 block text-[13px] text-body">
          Instruction
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="Pay rent to landlord, 5 QUSDC, on the 1st" className={field} aria-label="Instruction" />
        </label>
        <button
          disabled={tell.busy || !text.trim()}
          onClick={() =>
            tell.run(async () => {
              await service(`accounts/${a.account}/say`, "POST", { text: text.trim() });
              setText("");
              a.reload();
              a.refreshBalance();
              return "Recorded. It is in your timeline as a trusted memory.";
            })
          }
          className={`${primary} mt-3`}
        >
          {tell.busy ? "Recording…" : "Record it"}
        </button>
        {tell.err && <Err>{tell.err}</Err>}
        {tell.ok && <Ok>{tell.ok}</Ok>}
      </Box>
    </div>
  );
}

// ---- Overview: payees

export function AddPayee({ view }: { view: ViewDocument }) {
  const a = useConsoleActions();
  const r = useRun();
  const [openForm, setOpenForm] = useState(false);
  const [label, setLabel] = useState("");
  // who to pay: a QIE ID (name.qie, the spec's way) or a plain address
  const [who, setWho] = useState("");
  const [found, setFound] = useState<{ name: string; address: Address }>();
  const [capPerTx, setCapPerTx] = useState("5");
  const [capPerDay, setCapPerDay] = useState("5");
  if (!a) return null;
  const sym = view.token?.symbol ?? "tokens";
  const byAddress = isAddress(who);
  const isName = !byAddress && /^[a-z0-9][a-z0-9-]{0,62}(\.qie)?$/i.test(who);
  const name = isName ? (who.toLowerCase().endsWith(".qie") ? who.toLowerCase() : `${who.toLowerCase()}.qie`) : "";
  const theLabel = label.trim() || (found ? found.name.replace(/\.qie$/, "") : "");
  const ready = Boolean(theLabel) && (byAddress || (isName && found?.name === name));
  const reset = () => {
    setOpenForm(false);
    setLabel("");
    setWho("");
    setFound(undefined);
  };
  return (
    <div className="mt-3 border-t border-line pt-3">
      {!openForm ? (
        <button onClick={() => (setOpenForm(true), r.setOk(""))} className={small}>
          Add a payee
        </button>
      ) : (
        <div className="space-y-2.5 text-[13px] text-body">
          <label className="block">
            QIE ID or address
            <input
              value={who}
              onChange={(e) => (setWho(e.target.value.trim()), setFound(undefined))}
              placeholder="landlord.qie"
              className={`${field} mono`}
              aria-label="Payee QIE ID or address"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
          {isName && !found && (
            <button
              disabled={r.busy}
              onClick={() =>
                r.run(async () => {
                  const f = await service<{ name: string; address: Address }>(`accounts/${a.account}/resolve`, "POST", { qieId: name });
                  setFound(f);
                  return "";
                })
              }
              className={small}
            >
              {r.busy ? "Checking…" : "Check this QIE ID"}
            </button>
          )}
          {found && found.name === name && (
            <p className="rounded-md bg-[#e6f7f0] px-2.5 py-2 text-[13px] text-ink">
              <span className="mono">{found.name}</span> → <span className="mono">{short(found.address, 6)}</span>
              <span className="block text-[12px] text-body">Checked both ways: that address&apos;s QIE ID is {found.name}.</span>
            </p>
          )}
          <label className="block">
            Label
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={found ? found.name.replace(/\.qie$/, "") : "landlord"} className={field} aria-label="Payee label" />
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block">
              Per payment ({sym})
              <input value={capPerTx} onChange={(e) => setCapPerTx(e.target.value.trim())} inputMode="decimal" className={field} aria-label="Cap per payment" />
            </label>
            <label className="block">
              Per day ({sym})
              <input value={capPerDay} onChange={(e) => setCapPerDay(e.target.value.trim())} inputMode="decimal" className={field} aria-label="Cap per day" />
            </label>
          </div>
          <div className="flex gap-2">
            <button
              disabled={r.busy || !ready}
              onClick={() =>
                r.run(async () => {
                  await service(`accounts/${a.account}/payees`, "POST", { label: theLabel, ...(byAddress ? { address: who } : { qieId: name }), capPerTx, capPerDay });
                  const done = byAddress ? `Payee "${theLabel}" added on-chain.` : `Payee "${theLabel}" (${name}) added on-chain.`;
                  reset();
                  a.reload();
                  return done;
                })
              }
              className={primary}
            >
              {r.busy ? "Adding…" : "Add payee"}
            </button>
            <button onClick={reset} className="rounded-lg border border-line px-4 py-2 text-[14px] text-ink hover:bg-paper">
              Cancel
            </button>
          </div>
        </div>
      )}
      {r.err && <Err>{r.err}</Err>}
      {r.ok && <Ok>{r.ok}</Ok>}
    </div>
  );
}

export function RemovePayee({ label, active }: { label: string; active: boolean }) {
  const a = useConsoleActions();
  const r = useRun();
  const [sure, setSure] = useState(false);
  if (!a || !active) return null;
  return (
    <div className="mt-3">
      {!sure ? (
        <button onClick={() => setSure(true)} className={smallDanger}>
          Remove this payee
        </button>
      ) : (
        <span className="flex flex-wrap items-center gap-2 text-[13px] text-body">
          The vault will refuse any payment to it.
          <button
            disabled={r.busy}
            onClick={() =>
              r.run(async () => {
                await service(`accounts/${a.account}/removepayee/${encodeURIComponent(label)}`, "POST", {});
                setSure(false);
                a.reload();
                return "Removed on-chain.";
              })
            }
            className={smallDanger}
          >
            {r.busy ? "Removing…" : "Remove"}
          </button>
          <button onClick={() => setSure(false)} className="rounded-md border border-line px-2.5 py-1 text-xs text-ink hover:bg-paper">
            Keep it
          </button>
        </span>
      )}
      {r.err && <Err>{r.err}</Err>}
      {r.ok && <Ok>{r.ok}</Ok>}
    </div>
  );
}

// ---- Incident and seed pages: quarantine and release

interface Preview {
  memories?: unknown[] | number;
  decisions?: unknown[] | number;
  payments?: unknown[] | number;
}
const count = (x: unknown) => (Array.isArray(x) ? x.length : typeof x === "number" ? x : undefined);

export function QuarantineAction({ type, value, fallback }: { type: "source" | "memory"; value: string; fallback: React.ReactNode }) {
  const a = useConsoleActions();
  const r = useRun();
  const [preview, setPreview] = useState<Preview>();
  const [reason, setReason] = useState("");
  if (!a) return <>{fallback}</>;
  return (
    <div className="text-[13px] text-body">
      Not quarantined. Quarantine excludes everything from this {type} from what your agent can read, including anything written from it later. You can release it any time.
      {!preview ? (
        <div className="mt-3">
          <button
            disabled={r.busy}
            onClick={() =>
              r.run(async () => {
                const p = await service<{ preview?: Preview } & Preview>(`accounts/${a.account}/quarantine`, "POST", { type, value, preview: true, reason: "preview" });
                setPreview(p.preview ?? p);
              })
            }
            className={small}
          >
            {r.busy ? "Checking…" : "Preview the quarantine"}
          </button>
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          <p className="text-ink">
            {[
              count(preview.memories) !== undefined ? `${count(preview.memories)} memories` : "",
              count(preview.decisions) !== undefined ? `${count(preview.decisions)} decisions` : "",
              count(preview.payments) !== undefined ? `${count(preview.payments)} vault payments` : "",
            ]
              .filter(Boolean)
              .join(", ") || "The blast radius is ready"}{" "}
            would be excluded.
          </p>
          <label className="block">
            Reason (recorded on-chain)
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="token name tries to redirect rent" className={field} aria-label="Quarantine reason" />
          </label>
          <div className="flex gap-2">
            <button
              disabled={r.busy || !reason.trim()}
              onClick={() =>
                r.run(async () => {
                  await service(`accounts/${a.account}/quarantine`, "POST", { type, value, reason: reason.trim() });
                  setPreview(undefined);
                  a.reload();
                  a.refreshBalance();
                  return "Quarantined on-chain.";
                })
              }
              className={smallDanger}
            >
              {r.busy ? "Quarantining…" : "Quarantine"}
            </button>
            <button onClick={() => setPreview(undefined)} className="rounded-md border border-line px-2.5 py-1 text-xs text-ink hover:bg-paper">
              Cancel
            </button>
          </div>
        </div>
      )}
      {r.err && <Err>{r.err}</Err>}
      {r.ok && <Ok>{r.ok}</Ok>}
    </div>
  );
}

export function ReleaseAction({ seedId, released }: { seedId: number; released: boolean }) {
  const a = useConsoleActions();
  const r = useRun();
  const [reason, setReason] = useState("");
  const [openForm, setOpenForm] = useState(false);
  if (!a || released) return null;
  return (
    <div className="mt-3">
      {!openForm ? (
        <button onClick={() => (setOpenForm(true), r.setOk(""))} className={small}>
          Release this quarantine
        </button>
      ) : (
        <div className="max-w-[420px] space-y-2.5 text-[13px] text-body">
          <label className="block">
            Reason (recorded as your own statement)
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="false alarm: this token is ours" className={field} aria-label="Release reason" />
          </label>
          <div className="flex gap-2">
            <button
              disabled={r.busy || !reason.trim()}
              onClick={() =>
                r.run(async () => {
                  await service(`accounts/${a.account}/release`, "POST", { seedId, reason: reason.trim() });
                  setOpenForm(false);
                  a.reload();
                  return "Released. These memories count again.";
                })
              }
              className={small}
            >
              {r.busy ? "Releasing…" : "Release"}
            </button>
            <button onClick={() => setOpenForm(false)} className="rounded-md border border-line px-2.5 py-1 text-xs text-ink hover:bg-paper">
              Cancel
            </button>
          </div>
        </div>
      )}
      {r.err && <Err>{r.err}</Err>}
      {r.ok && <Ok>{r.ok}</Ok>}
    </div>
  );
}

// ---- Account tab and Overview: gas

export function LowGasNotice({ onOpen }: { onOpen: () => void }) {
  const a = useConsoleActions();
  if (!a?.balance?.low) return null;
  return (
    <p className="mb-4 rounded-xl border border-[#f5d49a] bg-tint-peach px-4 py-3 text-[13px] text-[#8a5300]">
      Your account is low on gas: recording memories and payments will stop when it runs out.{" "}
      <button onClick={onOpen} className="font-medium underline">
        Top up in the Account tab
      </button>
    </p>
  );
}

export function GasPanel() {
  const a = useConsoleActions();
  const w = useWallet();
  const r = useRun();
  const [amount, setAmount] = useState("0.02");
  if (!a) return null;
  const b = a.balance;
  const topUp = () =>
    r.run(async () => {
      if (!b) throw new Error("The balances have not loaded yet.");
      if (!w.wallet || !w.account) throw new Error("Connect your wallet first.");
      if (!/^\d{1,4}(\.\d{1,18})?$/.test(amount) || Number(amount) <= 0) throw new Error("Enter an amount of QIE, like 0.02.");
      if (w.chainId !== a.chainId) await w.switchTo(a.chainId);
      const wc = createWalletClient({ account: w.account, transport: custom(noFillTransaction(w.wallet.provider)) });
      const pc = createPublicClient({ transport: custom(w.wallet.provider) });
      for (const to of [b.submitter.address, b.signer.address] as Address[]) {
        const hash = await wc.sendTransaction({ to, value: parseEther(amount), account: w.account, chain: null });
        const rc = await pc.waitForTransactionReceipt({ hash });
        if (rc.status !== "success") throw new Error("The transfer failed on-chain.");
      }
      a.refreshBalance();
      return `Sent ${amount} QIE to each.`;
    });
  return (
    <div className="mb-5">
      <Box title="Gas for your account">
        <p className="text-[13px] leading-relaxed text-body">The Tyrell service pays gas for your account from these two addresses: one records memories and quarantines, the other sends vault payments. You fund them from your wallet.</p>
        {a.balanceError && !b && <Err>{a.balanceError}</Err>}
        {b && (
          <dl className="mt-3 grid grid-cols-[92px_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]">
            <dt className="text-muted">Submitter</dt>
            <dd className="text-ink">
              <span className="mono">{Number(b.submitter.qie).toFixed(4)} QIE</span> <span className="mono text-xs text-muted">{short(b.submitter.address, 4)}</span>
            </dd>
            <dt className="text-muted">Signer</dt>
            <dd className="text-ink">
              <span className="mono">{Number(b.signer.qie).toFixed(4)} QIE</span> <span className="mono text-xs text-muted">{short(b.signer.address, 4)}</span>
            </dd>
          </dl>
        )}
        {b?.low && <p className="mt-3 text-[13px] text-[#8a5300]">Low: top up soon, or memories and payments will stop.</p>}
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <label className="block w-[140px] text-[13px] text-body">
            QIE to each
            <input value={amount} onChange={(e) => setAmount(e.target.value.trim())} inputMode="decimal" className={field} aria-label="QIE to each gas address" />
          </label>
          {w.account ? (
            <button disabled={r.busy || !b} onClick={topUp} className={primary}>
              {r.busy ? "Confirm in your wallet…" : "Top up from my wallet"}
            </button>
          ) : (
            <button onClick={() => w.openSheet()} className={primary}>
              Connect wallet
            </button>
          )}
          <span className="pb-2 text-xs text-muted">on {chainName(a.chainId)}</span>
        </div>
        {r.err && <Err>{r.err}</Err>}
        {r.ok && <Ok>{r.ok}</Ok>}
      </Box>
    </div>
  );
}
