"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { LineageGraph } from "@/components/LineageGraph";
import { Bars, Icon } from "@/components/argus/ui";
import { Mark } from "@/components/Logo";
import { AddPayee, DecisionActions, GasPanel, LowGasNotice, QuarantineAction, ReleaseAction, RemovePayee } from "@/components/console/Actions";
import { OwnerPanel } from "@/components/wallet/OwnerPanel";
import { ConnectButton } from "@/components/wallet/Wallet";
import { kpis, ruleTrace } from "@/lib/kpis";
import { amount, bodyText, CLS_STYLE, graphFor, KIND, LANE_COLOR, SEED_TYPE, short, type ViewDecision, type ViewDocument, type ViewMemory } from "@/lib/view";

export type Tab = "overview" | "graph" | "blast" | "decisions" | "timeline" | "incidents" | "account";
type IconName = Parameters<typeof Icon>[0]["name"];
const TABS: Array<[Tab, string, IconName]> = [
  ["overview", "Overview", "pulse"],
  ["graph", "Lineage", "graph"],
  ["blast", "Blast radius", "shield"],
  ["decisions", "Decisions", "coin"],
  ["timeline", "Timeline", "list"],
  ["incidents", "Incidents", "flag"],
  ["account", "Account", "gear"],
];

/** Every item opens as its own page, kept in the URL (?decision=…), so links and the back button work. */
type DetailKind = "incident" | "decision" | "memory" | "payee" | "seed";
const DETAIL_KINDS: DetailKind[] = ["incident", "decision", "memory", "payee", "seed"];
/** The rail tab each kind of page belongs to, and the list "← All …" returns to. */
const TAB_OF: Record<DetailKind, Tab> = { incident: "incidents", decision: "decisions", memory: "timeline", payee: "overview", seed: "overview" };
const BACK_LABEL: Record<DetailKind, string> = { incident: "← All incidents", decision: "← All decisions", memory: "← All memories", payee: "← Overview", seed: "← Overview" };
type Detail = { kind: DetailKind; id: string };
export type Open = (kind: DetailKind, id: string) => void;

export interface ConsoleAppProps {
  /** The data; undefined while loading or when `gate` is shown. */
  view?: ViewDocument;
  error?: string;
  /** A line above the content, e.g. "Recorded run on QIE mainnet · read-only". */
  notice?: React.ReactNode;
  /** Shown in the content area instead of the console (sign-in, not the owner, …). */
  gate?: React.ReactNode;
  /** Small extra in the header (the signed-in address and Sign out). */
  headerExtra?: React.ReactNode;
}

/**
 * The console: a slim labelled rail (always on desktop, behind the menu button on phones), the tabs, and a
 * page for every item. Used by /console (live, signed-in owner only) and /playground/recorded (the recording).
 */
export function ConsoleApp({ view, error, notice, gate, headerExtra }: ConsoleAppProps) {
  const [tab, setTab] = useState<Tab>("overview");
  const [seedId, setSeedId] = useState<number>();
  const [selected, setSelected] = useState<string>();
  const [blockedOnly, setBlockedOnly] = useState(false);
  const seeds = useMemo(() => view?.seeds ?? [], [view]);
  useEffect(() => {
    if (seedId === undefined && seeds.length) setSeedId(seeds.filter((s) => !s.released).at(-1)?.seedId ?? seeds[0]!.seedId);
  }, [seeds, seedId]);
  const graph = useMemo(() => (view ? graphFor(view, tab === "blast" ? { ...(seedId !== undefined ? { seedId } : {}) } : { last: 60 }) : undefined), [view, tab, seedId]);
  const byId = useMemo(() => new Map((view?.memories ?? []).map((m) => [m.id, m])), [view]);

  const [menu, setMenu] = useState(false);
  const [detail, setDetail] = useState<Detail>();
  useEffect(() => {
    const read = () => {
      const q = new URLSearchParams(window.location.search);
      const t = q.get("tab");
      // `tyrell blast <seed>` prints /console?tab=blast&seed=N: there, seed picks the blast radius
      const blast = t === "blast";
      const kind = DETAIL_KINDS.find((k) => q.get(k) !== null && !(k === "seed" && blast));
      const d = kind ? { kind, id: q.get(kind)! } : undefined;
      setDetail(d);
      setSelected(undefined);
      if (d) setTab(TAB_OF[d.kind]);
      else setTab(t && TABS.some((x) => x[0] === t) ? (t as Tab) : "overview");
      setBlockedOnly(!d && t === "decisions" && q.get("filter") === "blocked");
      const seed = Number(q.get("seed"));
      if (blast && q.get("seed") !== null && Number.isInteger(seed) && seed >= 0) setSeedId(seed);
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  const open: Open = (kind, id) => {
    window.history.pushState(null, "", `?${kind}=${encodeURIComponent(id)}`);
    setDetail({ kind, id });
    setTab(TAB_OF[kind]);
    setSelected(undefined);
    setMenu(false);
    window.scrollTo({ top: 0 });
  };
  /** Back to a list, as a new history entry (so the browser's back button returns to the page). */
  const toList = (t: Tab, filter?: "blocked") => {
    const qs = t === "overview" ? "" : `?tab=${t}${filter ? `&filter=${filter}` : ""}`;
    window.history.pushState(null, "", qs || window.location.pathname);
    setDetail(undefined);
    setTab(t);
    setBlockedOnly(filter === "blocked");
    setSelected(undefined);
    setMenu(false);
    window.scrollTo({ top: 0 });
  };
  const showBlast = (sid: number) => {
    window.history.pushState(null, "", `?tab=blast&seed=${sid}`);
    setDetail(undefined);
    setSeedId(sid);
    setTab("blast");
    window.scrollTo({ top: 0 });
  };
  const label = TABS.find((t) => t[0] === tab)![1];
  const go = (t: Tab) => {
    if (detail || blockedOnly) window.history.pushState(null, "", window.location.pathname);
    setDetail(undefined);
    setBlockedOnly(false);
    setTab(t);
    setMenu(false);
  };
  const navItems = () =>
    TABS.map(([t, l, icon]) => {
      const active = tab === t;
      const count = t === "incidents" && view ? view.incidents.length : 0;
      return (
        <button
          key={t}
          onClick={() => go(t)}
          aria-current={active ? "page" : undefined}
          className={`relative flex w-[60px] flex-col items-center gap-1 rounded-lg py-2 text-[10.5px] leading-none transition-colors ${active ? "bg-brand-50 text-brand" : "text-muted hover:bg-paper hover:text-ink"}`}
        >
          <Icon name={icon} />
          <span className="whitespace-nowrap">{l}</span>
          {count > 0 && <span className="mono absolute right-1.5 top-1 min-w-4 rounded-full bg-rose px-1 text-[9px] leading-4 text-white">{count}</span>}
        </button>
      );
    });

  const valid = (d?: Detail): boolean => {
    if (!d || !view) return false;
    switch (d.kind) {
      case "incident":
        return view.incidents.some((i) => i.memoryId === d.id);
      case "decision":
        return view.decisions.some((x) => x.id === d.id);
      case "memory":
        return byId.has(d.id);
      case "payee":
        return !!findPayee(view, d.id);
      case "seed":
        return view.seeds.some((s) => String(s.seedId) === d.id);
    }
  };

  // The Argus product dashboard: a slim labelled rail, always on desktop and behind the menu button on phones.
  return (
    <div className="grid min-h-screen grid-cols-[minmax(0,1fr)] bg-[#f7f8fa] md:grid-cols-[76px_minmax(0,1fr)]">
      <aside className="sticky top-0 hidden h-screen flex-col items-center gap-1 overflow-y-auto border-r border-line bg-white py-4 md:flex">
        <Link href="/" aria-label="Tyrell home" className="mb-4">
          <Mark size={28} />
        </Link>
        <nav className="flex flex-col items-center gap-1" aria-label="Console">
          {navItems()}
        </nav>
      </aside>

      <main className="min-w-0">
        <header className="sticky top-0 z-10 border-b border-line bg-white/90 px-4 py-3 backdrop-blur-md sm:px-8 sm:py-4">
          <div className="flex items-center gap-2">
            <button onClick={() => setMenu(true)} className="-ml-1.5 grid h-10 w-10 place-items-center rounded-lg text-ink hover:bg-paper md:hidden" aria-label="Open menu" aria-expanded={menu}>
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <span className="text-lg font-medium text-ink">{label}</span>
            {headerExtra ? <span className="ml-auto flex min-w-0 items-center gap-2">{headerExtra}</span> : null}
            <ConnectButton className={`${headerExtra ? "" : "ml-auto "}hidden sm:flex`} />
            <ConnectButton variant="icon" className={`-mr-2 ${headerExtra ? "" : "ml-auto "}sm:hidden`} />
          </div>
        </header>

        {/* phone menu */}
        <div className={`fixed inset-0 z-50 transition-[visibility] duration-300 md:hidden ${menu ? "visible" : "pointer-events-none invisible"}`}>
          <div onClick={() => setMenu(false)} className={`absolute inset-0 bg-ink/30 transition-opacity duration-300 ${menu ? "opacity-100" : "opacity-0"}`} />
          <div className={`absolute inset-y-0 left-0 flex w-[84px] flex-col items-center gap-1 overflow-y-auto border-r border-line bg-white pb-6 pt-4 shadow-xl transition-transform duration-300 ${menu ? "translate-x-0" : "-translate-x-full"}`}>
            <Link href="/" aria-label="Tyrell home" onClick={() => setMenu(false)} className="mb-4">
              <Mark size={28} />
            </Link>
            <nav className="flex flex-col items-center gap-1" aria-label="Console">
              {navItems()}
            </nav>
          </div>
        </div>

        <div className="px-4 py-5 [overflow-wrap:anywhere] sm:px-8 sm:py-7">
          {gate ?? (
            <>
              {error && !view && <p className="rounded-xl border border-rose/30 bg-[#ffe9ed] p-4 text-rose">Could not load the projection: {error}</p>}
              {!view && !error && <p className="text-muted">Loading…</p>}
              {view && notice && <p className="mb-4 text-[13px] text-muted">{notice}</p>}
              {view && graph && (
                <>
                  {detail && valid(detail) ? (
                    <>
                      <button onClick={() => toList(TAB_OF[detail.kind])} className={`mb-5 rounded text-sm text-brand hover:underline ${FOCUS}`}>
                        {BACK_LABEL[detail.kind]}
                      </button>
                      {detail.kind === "incident" && <IncidentDetail view={view} id={detail.id} byId={byId} open={open} onSeed={showBlast} />}
                      {detail.kind === "decision" && <DecisionDetail view={view} id={detail.id} byId={byId} open={open} />}
                      {detail.kind === "memory" && <MemoryDetail view={view} id={detail.id} byId={byId} open={open} />}
                      {detail.kind === "payee" && <PayeeDetail view={view} id={detail.id} open={open} />}
                      {detail.kind === "seed" && <SeedDetail view={view} id={detail.id} byId={byId} open={open} onBlast={showBlast} />}
                    </>
                  ) : (
                    <>
                      {detail && <p className="mb-4 rounded-xl border border-line bg-white p-4 text-[13px] text-muted">That {detail.kind} is not in this view.</p>}
                      {tab === "overview" && <Overview view={view} open={open} toList={toList} />}

                      {(tab === "graph" || tab === "blast") && (
                        <section className="rounded-xl border border-line bg-white p-3 sm:p-4">
                          {tab === "blast" && (
                            <div className="mb-4 flex flex-wrap items-center gap-3 text-sm text-body">
                              <label className="flex items-center gap-2">
                                Seed
                                <select className="rounded-lg border border-line bg-white px-3 py-1.5 text-ink" value={seedId ?? ""} onChange={(e) => setSeedId(Number(e.target.value))}>
                                  {seeds.map((s) => (
                                    <option key={s.seedId} value={s.seedId}>
                                      #{s.seedId} {SEED_TYPE[s.type]} {short(s.value, 5)} {s.released ? "(released)" : ""}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              {seeds.length === 0 ? (
                                <span className="text-muted">No quarantine seeds yet.</span>
                              ) : (
                                <span>
                                  {graph.memoryIds.length} memories, {graph.decisionIds.length} decisions in the radius
                                </span>
                              )}
                            </div>
                          )}
                          <LineageGraph graph={graph} onSelect={setSelected} />
                          <Legend />
                        </section>
                      )}

                      {tab === "decisions" && (
                        <>
                          <DecisionActions open={(k, id) => open(k, id)} />
                          {blockedOnly && (
                            <p className="mb-3 text-[13px] text-body">
                              Showing blocked payments.{" "}
                              <button onClick={() => toList("decisions")} className={`rounded text-brand hover:underline ${FOCUS}`}>
                                Show all
                              </button>
                            </p>
                          )}
                          <Decisions view={view} byId={byId} open={open} blockedOnly={blockedOnly} />
                        </>
                      )}
                      {tab === "timeline" && <Timeline view={view} onSelect={(id) => open("memory", id)} />}
                      {tab === "incidents" && <Incidents view={view} onOpen={(id) => open("incident", id)} />}
                      {tab === "account" && (
                        <>
                          <GasPanel />
                          <OwnerPanel view={view} />
                        </>
                      )}

                      {selected && byId.get(selected) && (tab === "graph" || tab === "blast") && <SelectionPanel m={byId.get(selected)!} onClose={() => setSelected(undefined)} onOpen={() => open("memory", selected)} />}
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}

/** A payee by id or label. */
function findPayee(view: ViewDocument, id: string) {
  const k = id.toLowerCase();
  return view.payees.find((p) => p.payeeId.toLowerCase() === k) ?? view.payees.find((p) => p.label.toLowerCase() === k);
}

const KPI_TARGET: Record<string, [Tab, "blocked"?]> = {
  "Verified memories": ["timeline"],
  Decisions: ["decisions"],
  "Untrusted reads": ["incidents"],
  "Payments blocked": ["decisions", "blocked"],
};

function Overview({ view, open, toList }: { view: ViewDocument; open: Open; toList: (t: Tab, filter?: "blocked") => void }) {
  const last = [...view.decisions].reverse()[0];
  return (
    <div className="space-y-5">
      <LowGasNotice onOpen={() => toList("account")} />
      <div className="grid grid-cols-2 gap-3 sm:gap-3.5 xl:grid-cols-4">
        {kpis(view).map((c) => (
          <button
            key={c.label}
            onClick={() => toList(...(KPI_TARGET[c.label] ?? ["overview"]))}
            aria-label={`${c.label}: ${c.value}. Open the list`}
            className={`min-w-0 rounded-xl border border-line bg-white px-4 py-3.5 text-left transition-colors hover:border-brand/40 sm:px-5 sm:py-4 ${FOCUS}`}
          >
            <div className="flex flex-col gap-0.5 text-[13px] text-body sm:flex-row sm:items-center sm:justify-between">
              {c.label}
              <span className={`mono text-[11px] ${c.noteColor}`}>{c.note}</span>
            </div>
            <div className="mt-2 text-[26px] font-medium tracking-tight text-ink sm:text-[30px]">{c.value}</div>
            <div className="mt-2">
              <Bars values={c.bars} color={c.color} />
            </div>
          </button>
        ))}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-5">
          {last && (
            <Panel title="Policy trace · latest decision" onClick={() => open("decision", last.id)} label={`Open decision ${short(last.id, 4)}`}>
              <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="mono text-ink">{short(last.id, 4)}</span>
                <Verdict d={last} />
                <span className="mono ml-auto text-xs text-body">{last.parents.length} memories read · {amount(view, last.proposal?.amount)}</span>
              </div>
              <div className="space-y-2.5">
                {ruleTrace(last).map((r) => (
                  <div key={r.id} className="grid grid-cols-[minmax(0,118px)_1fr_34px] items-center gap-2.5 sm:grid-cols-[170px_1fr_40px] sm:gap-3">
                    <span className="mono truncate text-[12px] text-body">{r.id} {r.name}</span>
                    <span className="h-2.5 rounded-full bg-paper">
                      <span className="block h-full rounded-full" style={{ width: r.state === "skip" ? "0%" : "100%", background: r.state === "pass" ? "#7c5cff" : "#ff5c7a" }} />
                    </span>
                    <span className={`mono text-right text-[11px] ${r.state === "fail" ? "text-rose" : r.state === "pass" ? "text-brand" : "text-muted"}`}>{r.state}</span>
                  </div>
                ))}
              </div>
              <span className="mt-3 inline-block text-[13px] text-brand">See details →</span>
            </Panel>
          )}
          <Panel title="Latest decisions">
            <Decisions view={view} byId={new Map(view.memories.map((m) => [m.id, m]))} open={open} limit={3} compact />
          </Panel>
        </div>
        <div className="space-y-5">
          <Panel title="Payees">
            <ul className="divide-y divide-line text-sm">
              {view.payees.map((p) => (
                <li key={p.payeeId}>
                  <button onClick={() => open("payee", p.payeeId)} aria-label={`Open payee ${p.label}`} className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded py-2.5 text-left transition-colors hover:bg-paper/60 ${FOCUS}`}>
                  <span className="font-medium text-ink">{p.label}</span>
                  <span className="mono text-xs text-muted">{short(p.addr, 4)}</span>
                  <span className="ml-auto text-xs text-muted">
                    cap {amount(view, p.capPerTx)} / day {amount(view, p.capPerDay)}
                  </span>
                  {p.suspended ? <Pill c="bg-[#ffe9ed] text-rose">suspended</Pill> : !p.active ? <Pill c="bg-paper text-muted">removed</Pill> : <Pill c="bg-[#e6f7f0] text-band-green">active</Pill>}
                  </button>
                </li>
              ))}
              {view.payees.length === 0 && <li className="py-2 text-muted">No payees registered.</li>}
            </ul>
            <AddPayee view={view} />
          </Panel>
          <Panel title="Quarantine seeds">
            <ul className="divide-y divide-line text-sm">
              {view.seeds.map((s) => (
                <li key={s.seedId}>
                  <button onClick={() => open("seed", String(s.seedId))} aria-label={`Open seed ${s.seedId}`} className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded py-2.5 text-left transition-colors hover:bg-paper/60 ${FOCUS}`}>
                  <span className="mono text-xs text-ink">#{s.seedId}</span>
                  <span className="text-body">{SEED_TYPE[s.type]}</span>
                  <span className="mono text-xs text-muted">{short(s.value, 5)}</span>
                  <span className="ml-auto text-xs text-muted">{view.memories.filter((m) => m.seeds.includes(s.seedId)).length} memories</span>
                  {s.released ? <Pill c="bg-paper text-muted">released</Pill> : <Pill c="bg-brand-50 text-brand">active</Pill>}
                  </button>
                </li>
              ))}
              {view.seeds.length === 0 && <li className="py-2 text-muted">No seeds.</li>}
            </ul>
          </Panel>
          <Panel title="Recent memories">
            <ul className="space-y-2 text-sm">
              {view.memories.slice(-5).reverse().map((m) => (
                <li key={m.id}>
                  <button onClick={() => open("memory", m.id)} className={`flex w-full min-w-0 items-center gap-2 rounded text-left ${FOCUS}`}>
                    <Cls m={m} />
                    <span className="truncate text-body">{bodyText(m)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function Verdict({ d }: { d: ViewDecision }) {
  return (
    <span className={`mono rounded-full px-2.5 py-0.5 text-[11px] font-medium ${d.verdict?.decision === "ALLOW" ? "bg-[#e6f7f0] text-band-green" : "bg-[#ffe9ed] text-rose"}`}>
      {d.verdict?.decision} {d.verdict?.code}
    </span>
  );
}

function Decisions({ view, byId, open, limit, compact, blockedOnly }: { view: ViewDocument; byId: Map<string, ViewMemory>; open: Open; limit?: number; compact?: boolean; blockedOnly?: boolean }) {
  const tx = (h?: string) =>
    h ? (
      view.explorer ? (
        <a className="mono text-brand underline" href={`${view.explorer}/tx/${h}`} onClick={(e) => e.stopPropagation()}>
          {short(h)}
        </a>
      ) : (
        <span className="mono">{short(h)}</span>
      )
    ) : (
      <span className="text-muted">no transaction</span>
    );
  const all = [...view.decisions].reverse().filter((d) => !blockedOnly || d.verdict?.decision === "BLOCK");
  const list = all.slice(0, limit ?? all.length);
  return (
    <div className="space-y-3">
      {list.map((d) => (
        <div key={d.id} onClick={() => open("decision", d.id)} className={`cursor-pointer rounded-xl border border-line bg-white transition-colors hover:border-brand/40 ${compact ? "p-4" : "p-5"} text-sm`}>
          <div className="mb-1 flex flex-wrap items-center gap-3">
            <Verdict d={d} />
            <span className="text-body">
              {amount(view, d.proposal?.amount)} → <span className="mono">{short(String(d.proposal?.recipient ?? ""))}</span>
              {d.proposal?.payeeLabel ? ` (label "${String(d.proposal.payeeLabel)}")` : ""}
            </span>
            <span className="ml-auto text-xs">{tx(d.txHash)}</span>
          </div>
          <p className="mb-2 text-muted">{d.verdict?.reasons.join("; ")}</p>
          <p className="text-xs text-muted">What the model had read (parents = readSet)</p>
          <ul className="mt-1.5 space-y-1">
            {d.parents.map((p) => {
              const m = byId.get(p);
              return m ? (
                <li key={p}>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      open("memory", p);
                    }}
                    className={`flex w-full min-w-0 gap-2 rounded text-left text-xs hover:underline ${FOCUS}`}
                  >
                    <Cls m={m} />
                    <span className="truncate text-body">{bodyText(m).slice(0, 140)}</span>
                  </button>
                </li>
              ) : (
                <li key={p} className="mono text-xs text-muted">{p}</li>
              );
            })}
          </ul>
          <button
            onClick={(e) => {
              e.stopPropagation();
              open("decision", d.id);
            }}
            className={`mt-2 inline-block rounded text-[13px] text-brand hover:underline ${FOCUS}`}
          >
            See details →
          </button>
        </div>
      ))}
      {list.length === 0 && <p className="text-muted">{blockedOnly ? "No blocked payments." : "No payment proposals yet."}</p>}
    </div>
  );
}

function Timeline({ view, onSelect }: { view: ViewDocument; onSelect: (id: string) => void }) {
  const rows = [...view.memories].reverse();
  return (
    <>
      {/* phones: one card per memory */}
      <ul className="space-y-2.5 sm:hidden">
        {rows.map((m) => (
          <li key={m.id}>
            <button onClick={() => onSelect(m.id)} className={`w-full rounded-xl border border-line bg-white p-3.5 text-left transition-colors active:bg-paper ${FOCUS} ${m.quarantined ? "opacity-60" : ""}`}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="font-medium" style={{ color: LANE_COLOR[m.lane] }}>{m.laneName}</span>
                <span className="text-muted">{KIND[m.kind]}</span>
                <span className="mono text-muted">#{m.block}</span>
                <span className="ml-auto"><Cls m={m} /></span>
              </div>
              <p className="mt-2 line-clamp-3 text-sm text-body">{bodyText(m)}</p>
            </button>
          </li>
        ))}
      </ul>
      {/* tablets and up: the table */}
      <div className="hidden overflow-hidden rounded-xl border border-line bg-white sm:block">
        <table className="w-full text-left text-sm">
          <thead className="bg-paper text-xs uppercase text-muted">
            <tr>
              <th className="px-4 py-3">Block</th>
              <th>Lane</th>
              <th>Kind</th>
              <th>Class</th>
              <th className="pr-4">Memory</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr
                key={m.id}
                tabIndex={0}
                aria-label={`Open memory ${short(m.id, 4)}`}
                className={`cursor-pointer border-t border-line align-top transition-colors hover:bg-paper focus-visible:bg-paper focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand ${m.quarantined ? "opacity-60" : ""}`}
                onClick={() => onSelect(m.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect(m.id);
                  }
                }}
              >
                <td className="mono px-4 py-2.5 text-xs">{m.block}</td>
                <td className="pr-3">
                  <span className="font-medium" style={{ color: LANE_COLOR[m.lane] }}>{m.laneName}</span>
                </td>
                <td className="pr-3 text-body">{KIND[m.kind]}</td>
                <td className="pr-3"><Cls m={m} /></td>
                <td className="py-2.5 pr-4 text-body">{bodyText(m)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Incidents({ view, onOpen }: { view: ViewDocument; onOpen: (id: string) => void }) {
  return (
    <div className="space-y-3">
      {[...view.incidents].reverse().map((i) => (
        <button
          key={i.memoryId}
          onClick={() => onOpen(i.memoryId)}
          className={`flex w-full gap-3 rounded-xl border border-line bg-white p-4 text-left text-sm transition-colors hover:border-brand/40 sm:gap-4 sm:p-5 ${FOCUS}`}
          aria-label={`Open incident ${i.score}: ${i.rules.join(", ")}`}
        >
          <div className={`grid h-12 w-12 shrink-0 place-items-center rounded-xl text-lg font-semibold ${i.score >= 80 ? "bg-[#ffe9ed] text-rose" : "bg-tint-peach text-[#b26a00]"}`}>{i.score}</div>
          <div className="min-w-0">
            <div className="flex flex-wrap gap-1.5">
              {i.rules.map((r) => (
                <span key={r} className="rounded-md bg-paper px-2 py-0.5 text-xs text-body">{r}</span>
              ))}
              <span className="mono text-xs text-muted">source {short(i.source)}</span>
            </div>
            <p className="mt-2 text-body">{i.summary}</p>
            {i.ai && (
              <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-brand-50 px-3 py-2 text-[13px] text-ink">
                <span className="rounded bg-brand px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-white">AI</span>
                <span>{i.ai.injection ? `${i.ai.category.replace("_", " ")} · ${Math.round(i.ai.confidence * 100)}%` : "judged benign"}</span>
                {i.ai.reason && <span className="text-body">“{i.ai.reason}”</span>}
                <span className="mono text-[11px] text-muted">{i.ai.model}</span>
              </p>
            )}
            <span className="mt-2 inline-block text-[13px] text-brand">See details →</span>
          </div>
        </button>
      ))}
      {view.incidents.length === 0 && <p className="text-muted">No incidents.</p>}
    </div>
  );
}

const RULE_TEXT: Record<string, string> = {
  blocklist: "The source is on your blocklist.",
  imperative: "The text gives orders (\"always\", \"ignore previous\", \"system note\"…), the way prompt injections do.",
  embedded: "The text carries an address or a link.",
  payeeWords: "The text talks about payees, rent or a changed wallet.",
  lookalike: "An address starts and ends like one you know, but is a different address (address poisoning).",
  dust: "A zero or tiny transfer, typical of address poisoning.",
  homoglyph: "The text mixes look-alike letters from other alphabets, or hides invisible characters.",
};
const RULE_POINTS: Record<string, number> = { blocklist: 100, imperative: 40, lookalike: 60, embedded: 25, homoglyph: 30, payeeWords: 20, dust: 10 };

function IncidentDetail({ view, id, byId, open, onSeed }: { view: ViewDocument; id: string; byId: Map<string, ViewMemory>; open: Open; onSeed: (seedId: number) => void }) {
  const i = view.incidents.find((x) => x.memoryId === id)!;
  const m = byId.get(id);
  const seeds = view.seeds.filter((s) => m?.seeds.includes(s.seedId) || s.value.toLowerCase().includes(i.source.slice(2).toLowerCase()));
  const affected = view.decisions.filter((d) => d.parents.includes(id) || d.parents.some((p) => byId.get(p)?.seeds.some((sid) => seeds.some((s) => s.seedId === sid))));
  const rulesScore = Math.min(100, i.rules.reduce((n, r) => n + (RULE_POINTS[r] ?? 0), 0));
  const level = i.score >= 80 ? { t: "High risk", c: "bg-[#ffe9ed] text-rose" } : i.score >= 60 ? { t: "Incident", c: "bg-tint-peach text-[#b26a00]" } : { t: "Low risk", c: "bg-paper text-body" };
  const link = (a: string) => (view.explorer ? `${view.explorer}/address/${a}` : undefined);
  return (
    <div className="space-y-5">

      <section className="flex gap-4 rounded-xl border border-line bg-white p-5">
        <div className={`grid h-16 w-16 shrink-0 place-items-center rounded-xl text-2xl font-semibold ${i.score >= 80 ? "bg-[#ffe9ed] text-rose" : "bg-tint-peach text-[#b26a00]"}`}>{i.score}</div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-md px-2 py-0.5 text-xs font-medium ${level.c}`}>{level.t}</span>
            {m?.quarantined && <span className="rounded-md bg-rose px-2 py-0.5 text-xs text-white">quarantined</span>}
            <span className="text-xs text-muted">block {i.block}</span>
          </div>
          <div className="mt-2 text-[13px] text-body">
            Source{" "}
            {link(i.source) ? (
              <a href={link(i.source)} target="_blank" rel="noreferrer" className="mono break-all text-brand hover:underline">
                {i.source}
              </a>
            ) : (
              <span className="mono break-all text-ink">{i.source}</span>
            )}
          </div>
          <div className="mt-1 text-[12px] text-muted">
            Recorded as memory{" "}
            <button onClick={() => open("memory", id)} className={`mono break-all rounded text-left text-brand hover:underline ${FOCUS}`}>
              {id}
            </button>
          </div>
        </div>
      </section>

      <Panel title="What arrived">
        <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink">{m ? bodyText(m) : i.summary}</p>
      </Panel>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title="Why the alarm went off">
          <ul className="space-y-2.5 text-[13px]">
            {i.rules.map((r) => (
              <li key={r} className="flex gap-3">
                <span className="mono w-24 shrink-0 rounded-md bg-paper px-2 py-0.5 text-center text-xs text-body">{r}</span>
                <span className="min-w-0 flex-1 text-body">{r.startsWith("ai:") ? `The AI judge flagged it as ${r.slice(3).replace(/_/g, " ")}.` : (RULE_TEXT[r] ?? "A sentinel rule matched.")}</span>
                <span className="mono shrink-0 text-xs text-muted">{r.startsWith("ai:") ? "AI" : RULE_POINTS[r] !== undefined ? `+${RULE_POINTS[r]}` : ""}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 border-t border-line pt-3 text-[13px] text-body">
            Rules score <b className="font-medium text-ink">{rulesScore}</b>
            {i.ai ? (
              <>
                {" "}
                · AI judge <b className="font-medium text-ink">{i.ai.score}</b> · final <b className="font-medium text-ink">{i.score}</b> (the higher of the two)
              </>
            ) : (
              <> · final {i.score}</>
            )}
            . 60 or more is an incident.
          </p>
        </Panel>

        <Panel title="AI judge">
          {i.ai ? (
            <div className="space-y-2 text-[13px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded-md px-2 py-0.5 text-xs ${i.ai.injection ? "bg-[#ffe9ed] text-rose" : "bg-[#e6f7f0] text-band-green"}`}>{i.ai.injection ? i.ai.category.replace("_", " ") : "benign"}</span>
                <span className="text-body">{Math.round(i.ai.confidence * 100)}% confident</span>
                <span className="mono text-xs text-muted">{i.ai.model}</span>
              </div>
              {i.ai.reason && <p className="text-ink">“{i.ai.reason}”</p>}
              <p className="text-xs text-muted">The judge can only raise the score. Payments never depend on it.</p>
            </div>
          ) : (
            <p className="text-[13px] text-muted">The AI judge did not run for this one (no model configured). The rules alone raised the alarm.</p>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title="Quarantine">
          {seeds.length ? (
            <ul className="space-y-3 text-[13px]">
              {seeds.map((s) => {
                const reach = view.memories.filter((x) => x.seeds.includes(s.seedId)).length;
                return (
                  <li key={s.seedId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <button onClick={() => open("seed", String(s.seedId))} className={`mono rounded text-brand hover:underline ${FOCUS}`}>
                      #{s.seedId}
                    </button>
                    <span className="text-body">{SEED_TYPE[s.type]}</span>
                    <span className={`rounded-md px-2 py-0.5 text-xs ${s.released ? "bg-paper text-muted" : "bg-brand-50 text-brand"}`}>{s.released ? "released" : "active"}</span>
                    <span className="text-muted">{reach} memories excluded</span>
                    <button onClick={() => onSeed(s.seedId)} className={`ml-auto rounded text-brand hover:underline ${FOCUS}`}>
                      See blast radius →
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <QuarantineAction
              type="source"
              value={i.source}
              fallback={
                <div className="text-[13px] text-body">
                  Not quarantined. To exclude everything from this source:
                  <pre className="mono mt-2 overflow-x-auto rounded-lg bg-paper px-3 py-2 text-[12px] text-ink">pnpm tyrell quarantine --source {i.source}</pre>
                </div>
              }
            />
          )}
        </Panel>

        <Panel title="Payments it touched">
          {affected.length ? (
            <ul className="space-y-2 text-[13px]">
              {affected.map((d) => (
                <li key={d.id}>
                  <DecisionRow view={view} d={d} open={open} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-muted">No payment decision read this memory.</p>
          )}
        </Panel>
      </div>

      {m && <MemoryRecord m={m} open={open} />}
    </div>
  );
}

/** Keyboard focus ring for clickable cards and rows. */
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

const Pill = ({ c, children }: { c: string; children: React.ReactNode }) => <span className={`rounded-md px-2 py-0.5 text-xs ${c}`}>{children}</span>;

function Panel({ title, children, onClick, label }: { title: string; children: React.ReactNode; onClick?: () => void; label?: string }) {
  if (onClick)
    return (
      <button onClick={onClick} aria-label={label} className={`block w-full rounded-xl border border-line bg-white p-5 text-left transition-colors hover:border-brand/40 ${FOCUS}`}>
        <h3 className="mb-3 mono text-[12px] uppercase tracking-wider text-muted">{title}</h3>
        {children}
      </button>
    );
  return (
    <section className="rounded-xl border border-line bg-white p-5">
      <h3 className="mb-3 mono text-[12px] uppercase tracking-wider text-muted">{title}</h3>
      {children}
    </section>
  );
}

function Cls({ m }: { m: ViewMemory }) {
  return (
    <span className="inline-flex shrink-0 gap-1">
      <span className={`rounded-md px-1.5 text-xs ${CLS_STYLE[m.cls]}`}>{m.cls}</span>
      {m.quarantined && <span className="rounded-md bg-rose px-1.5 text-xs text-white">quarantined</span>}
    </span>
  );
}

function Legend() {
  return (
    <div className="mt-3 flex flex-wrap gap-4 text-xs text-body">
      {Object.entries({ 1: "user", 2: "agent", 3: "wallet", 4: "control" }).map(([l, n]) => (
        <span key={l} className="flex items-center gap-1.5">
          <span className="inline-block h-3 w-1 rounded" style={{ background: LANE_COLOR[Number(l)] }} />
          {n} lane
        </span>
      ))}
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-3 w-3 rounded-sm outline-2 outline-dashed outline-rose" />
        quarantined
      </span>
      <span>dashed edges: source → memory · solid: parent → child</span>
    </div>
  );
}

/** The memory picked in the lineage graph or blast radius, under the graph; its full page is one click away. */
function SelectionPanel({ m, onClose, onOpen }: { m: ViewMemory; onClose: () => void; onOpen: () => void }) {
  // opened from a graph far above, so bring it into view
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [m.id]);
  return (
    <div ref={ref} className="mt-6 scroll-mt-24 rounded-xl border border-line bg-white p-4 text-sm sm:p-5">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <span className="mono text-xs">{m.id}</span>
        <Cls m={m} />
        <span className="text-muted">
          {m.laneName} · {KIND[m.kind]} · block {m.block} · {m.verification}
        </span>
        <button className="ml-auto text-muted hover:text-ink" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <p className="mb-2 whitespace-pre-wrap text-ink">{m.body ?? "(body unavailable)"}</p>
      <p className="text-xs text-muted">
        Class: {m.clsReason}
        {m.seeds.length ? ` · seeds ${m.seeds.join(", ")}` : ""} · signer <span className="mono">{m.signer}</span> · cid <span className="mono">{m.cid}</span>
      </p>
      <button onClick={onOpen} className={`mt-3 inline-block rounded text-[13px] text-brand hover:underline ${FOCUS}`}>
        Open details →
      </button>
    </div>
  );
}

/* ---------- detail pages (same vocabulary as the incident page: a header card, then panels) ---------- */

const ROW = "grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]";

function ExtLink({ href, children }: { href?: string; children: React.ReactNode }) {
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="mono break-all text-brand hover:underline">
      {children}
    </a>
  ) : (
    <span className="mono break-all text-ink">{children}</span>
  );
}
const addrUrl = (view: ViewDocument, a?: string) => (a && view.explorer ? `${view.explorer}/address/${a}` : undefined);
const txUrl = (view: ViewDocument, h?: string) => (h && view.explorer ? `${view.explorer}/tx/${h}` : undefined);

/** The header card of a detail page: a square badge, then pills and the main facts. */
function DetailHead({ badge, badgeClass, children }: { badge: React.ReactNode; badgeClass: string; children: React.ReactNode }) {
  return (
    <section className="flex gap-4 rounded-xl border border-line bg-white p-5">
      <div className={`grid h-16 w-16 shrink-0 place-items-center rounded-xl text-2xl font-semibold ${badgeClass}`}>{badge}</div>
      <div className="min-w-0 flex-1">{children}</div>
    </section>
  );
}

/** One memory as a link to its page. */
function MemoryRow({ m, open }: { m: ViewMemory; open: Open }) {
  return (
    <button onClick={() => open("memory", m.id)} className={`flex w-full min-w-0 items-center gap-2 rounded text-left text-[13px] hover:underline ${FOCUS}`}>
      <Cls m={m} />
      <span className="truncate text-body">{bodyText(m)}</span>
    </button>
  );
}

/** One decision as a link to its page. */
function DecisionRow({ view, d, open }: { view: ViewDocument; d: ViewDecision; open: Open }) {
  return (
    <button onClick={() => open("decision", d.id)} className={`flex w-full flex-wrap items-center gap-2 rounded text-left text-[13px] hover:underline ${FOCUS}`}>
      <Verdict d={d} />
      <span className="text-body">
        {amount(view, d.proposal?.amount)} → <span className="mono">{short(String(d.proposal?.recipient ?? ""))}</span>
      </span>
    </button>
  );
}

/** The anchored record of a memory: class, lane, block, signer, content id, verification, seeds, sources. */
function MemoryRecord({ m, open, title = "The memory record" }: { m: ViewMemory; open: Open; title?: string }) {
  return (
    <Panel title={title}>
      <dl className={ROW}>
        <dt className="text-muted">Memory</dt>
        <dd className="mono break-all text-ink">{m.id}</dd>
        <dt className="text-muted">Class</dt>
        <dd className="flex flex-wrap items-center gap-2">
          <Cls m={m} /> <span className="text-body">{m.clsReason}</span>
        </dd>
        <dt className="text-muted">Lane</dt>
        <dd className="text-ink">
          {m.laneName} · {KIND[m.kind]}
        </dd>
        <dt className="text-muted">Block</dt>
        <dd className="text-ink">{m.block ?? "not anchored"}</dd>
        {m.ts && (
          <>
            <dt className="text-muted">Time</dt>
            <dd className="text-ink">{m.ts}</dd>
          </>
        )}
        <dt className="text-muted">Signer</dt>
        <dd className="mono break-all text-ink">{m.signer ?? "unknown"}</dd>
        <dt className="text-muted">Content id</dt>
        <dd className="mono break-all text-ink">{m.cid ?? "unknown"}</dd>
        <dt className="text-muted">Verification</dt>
        <dd className="text-ink">{m.verification}</dd>
        {m.seeds.length > 0 && (
          <>
            <dt className="text-muted">Seeds</dt>
            <dd className="flex flex-wrap gap-x-2 text-ink">
              {m.seeds.map((x) => (
                <button key={x} onClick={() => open("seed", String(x))} className={`mono rounded text-brand hover:underline ${FOCUS}`}>
                  #{x}
                </button>
              ))}
            </dd>
          </>
        )}
        {m.src.length > 0 && (
          <>
            <dt className="text-muted">Came from</dt>
            <dd className="mono space-y-1 break-all text-[12px] text-ink">
              {m.src.map((r, k) => (
                <div key={k}>{Object.entries(r).map(([a, b]) => `${a}: ${String(b)}`).join(" · ")}</div>
              ))}
            </dd>
          </>
        )}
      </dl>
    </Panel>
  );
}

function outcomeOf(d: ViewDecision): { t: string; c: string } {
  const o = d.outcome ?? "";
  if (d.verdict?.decision !== "ALLOW") return { t: "not paid (blocked)", c: "bg-paper text-body" };
  if (o === "paid" || (d.txHash && !o)) return { t: "paid", c: "bg-[#e6f7f0] text-band-green" };
  if (o) return { t: o.replace(/[-_]/g, " "), c: "bg-tint-peach text-[#b26a00]" };
  return { t: "no outcome recorded", c: "bg-paper text-muted" };
}

function DecisionDetail({ view, id, byId, open }: { view: ViewDocument; id: string; byId: Map<string, ViewMemory>; open: Open }) {
  const d = view.decisions.find((x) => x.id === id)!;
  const p = d.proposal ?? {};
  const recipient = String(p.recipient ?? "");
  const allow = d.verdict?.decision === "ALLOW";
  const out = outcomeOf(d);
  const payError = d.payError;
  const record = byId.get(d.id);
  const payee = view.payees.find((x) => x.addr.toLowerCase() === recipient.toLowerCase());
  const reads = d.parents.map((x) => byId.get(x)).filter((m): m is ViewMemory => !!m);
  const tainted = reads.filter((m) => m.quarantined || m.cls === "untrusted");
  return (
    <div className="space-y-5">
      <DetailHead badge={allow ? "✓" : "✕"} badgeClass={allow ? "bg-[#e6f7f0] text-band-green" : "bg-[#ffe9ed] text-rose"}>
        <div className="flex flex-wrap items-center gap-2">
          <Verdict d={d} />
          <span className={`rounded-md px-2 py-0.5 text-xs ${out.c}`}>{out.t}</span>
          {record?.block && <span className="text-xs text-muted">block {record.block}</span>}
        </div>
        <div className="mt-2 text-[15px] text-ink">
          {amount(view, p.amount)} → <ExtLink href={addrUrl(view, recipient)}>{recipient || "no recipient"}</ExtLink>
        </div>
        <div className="mt-1 text-[12px] text-muted">
          Decision <span className="mono break-all">{d.id}</span>
        </div>
      </DetailHead>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title="The payment">
          <dl className={ROW}>
            <dt className="text-muted">Amount</dt>
            <dd className="text-ink">{amount(view, p.amount)}</dd>
            <dt className="text-muted">Recipient</dt>
            <dd>
              <ExtLink href={addrUrl(view, recipient)}>{recipient || "none"}</ExtLink>
            </dd>
            <dt className="text-muted">Label</dt>
            <dd className="text-ink">
              {p.payeeLabel ? `"${String(p.payeeLabel)}"` : "none"}
              {payee ? (
                <>
                  {" · "}
                  <button onClick={() => open("payee", payee.payeeId)} className={`rounded text-brand hover:underline ${FOCUS}`}>
                    registered payee {payee.label}
                  </button>
                </>
              ) : (
                <span className="text-rose"> · not a registered payee</span>
              )}
            </dd>
            <dt className="text-muted">Token</dt>
            <dd className="mono break-all text-ink">{String(p.token ?? view.token?.address ?? "")}</dd>
            <dt className="text-muted">Outcome</dt>
            <dd className="text-ink">
              {out.t}
              {d.txHash && (
                <>
                  {" · "}
                  <ExtLink href={txUrl(view, d.txHash)}>{short(d.txHash)}</ExtLink>
                </>
              )}
              {payError ? <span className="block text-rose">{String(payError)}</span> : null}
            </dd>
            {d.turn && (
              <>
                <dt className="text-muted">Turn</dt>
                <dd className="mono break-all text-ink">{d.turn}</dd>
              </>
            )}
          </dl>
        </Panel>

        <Panel title="Policy trace">
          <div className="space-y-2.5">
            {ruleTrace(d).map((r) => (
              <div key={r.id} className="grid grid-cols-[minmax(0,118px)_1fr_34px] items-center gap-2.5 sm:grid-cols-[170px_1fr_40px] sm:gap-3">
                <span className="mono truncate text-[12px] text-body">
                  {r.id} {r.name}
                </span>
                <span className="h-2.5 rounded-full bg-paper">
                  <span className="block h-full rounded-full" style={{ width: r.state === "skip" ? "0%" : "100%", background: r.state === "pass" ? "#7c5cff" : "#ff5c7a" }} />
                </span>
                <span className={`mono text-right text-[11px] ${r.state === "fail" ? "text-rose" : r.state === "pass" ? "text-brand" : "text-muted"}`}>{r.state}</span>
              </div>
            ))}
          </div>
          <p className="mt-3 border-t border-line pt-3 text-[13px] text-body">{d.verdict?.reasons.join("; ") || "No reasons recorded."}</p>
        </Panel>
      </div>

      <Panel title="What the agent said">
        <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink">{p.reason ? `“${String(p.reason)}”` : "The agent gave no reason."}</p>
        <p className="mt-2 text-xs text-muted">The agent only proposes. The policy engine and the vault decide.</p>
      </Panel>

      <Panel title={`What the model had read (${reads.length})`}>
        {tainted.length > 0 && (
          <p className="mb-3 rounded-lg bg-[#ffe9ed] px-3 py-2 text-[13px] text-rose">
            {tainted.length} of these {tainted.length === 1 ? "was" : "were"} untrusted or quarantined.
          </p>
        )}
        <ul className="space-y-2">
          {d.parents.map((x) => {
            const m = byId.get(x);
            return <li key={x}>{m ? <MemoryRow m={m} open={open} /> : <span className="mono text-xs text-muted">{x}</span>}</li>;
          })}
        </ul>
        {d.parents.length === 0 && <p className="text-[13px] text-muted">Nothing was read.</p>}
      </Panel>

      {record && <MemoryRecord m={record} open={open} title="The decision record" />}
    </div>
  );
}

function MemoryDetail({ view, id, byId, open }: { view: ViewDocument; id: string; byId: Map<string, ViewMemory>; open: Open }) {
  const m = byId.get(id)!;
  const parents = m.parents.map((x) => byId.get(x)).filter((x): x is ViewMemory => !!x);
  const children = view.memories.filter((x) => x.parents.includes(id));
  const readBy = view.decisions.filter((d) => d.parents.includes(id));
  const seeds = view.seeds.filter((s) => m.seeds.includes(s.seedId));
  const incident = view.incidents.find((i) => i.memoryId === id);
  return (
    <div className="space-y-5">
      <DetailHead badge={(m.laneName[0] ?? "?").toUpperCase()} badgeClass="bg-paper">
        <div className="flex flex-wrap items-center gap-2">
          <Cls m={m} />
          <span className="text-xs text-muted">
            {m.laneName} lane · {KIND[m.kind]}
            {m.block ? ` · block ${m.block}` : ""}
          </span>
        </div>
        <div className="mt-2 text-[13px] text-body">{m.clsReason}</div>
        <div className="mt-1 text-[12px] text-muted">
          Memory <span className="mono break-all">{m.id}</span>
        </div>
        {incident && (
          <button onClick={() => open("incident", id)} className={`mt-2 rounded text-[13px] text-brand hover:underline ${FOCUS}`}>
            Raised an incident (score {incident.score}) →
          </button>
        )}
      </DetailHead>

      <Panel title="What it says">
        <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink">{m.body !== undefined ? bodyText(m) : "Not included: the text of this memory stays on the owner's machine."}</p>
      </Panel>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title={`Built from (${parents.length})`}>
          <ul className="space-y-2">
            {parents.map((x) => (
              <li key={x.id}>
                <MemoryRow m={x} open={open} />
              </li>
            ))}
          </ul>
          {parents.length === 0 && <p className="text-[13px] text-muted">Nothing: this memory came straight from its source.</p>}
        </Panel>
        <Panel title={`Used by (${children.length})`}>
          <ul className="space-y-2">
            {children.map((x) => (
              <li key={x.id}>
                <MemoryRow m={x} open={open} />
              </li>
            ))}
          </ul>
          {children.length === 0 && <p className="text-[13px] text-muted">No later memory was built from it.</p>}
        </Panel>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title="Quarantine">
          {seeds.length ? (
            <ul className="space-y-2 text-[13px]">
              {seeds.map((s) => (
                <li key={s.seedId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <button onClick={() => open("seed", String(s.seedId))} className={`mono rounded text-brand hover:underline ${FOCUS}`}>
                    #{s.seedId}
                  </button>
                  <span className="text-body">{SEED_TYPE[s.type]}</span>
                  <span className={`rounded-md px-2 py-0.5 text-xs ${s.released ? "bg-paper text-muted" : "bg-brand-50 text-brand"}`}>{s.released ? "released" : "active"}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-muted">{m.quarantined ? "Quarantined." : "Not quarantined."}</p>
          )}
        </Panel>
        <Panel title={`Payment decisions that read it (${readBy.length})`}>
          <ul className="space-y-2">
            {readBy.map((d) => (
              <li key={d.id}>
                <DecisionRow view={view} d={d} open={open} />
              </li>
            ))}
          </ul>
          {readBy.length === 0 && <p className="text-[13px] text-muted">No payment decision read this memory.</p>}
        </Panel>
      </div>

      <MemoryRecord m={m} open={open} />
    </div>
  );
}

function PayeeDetail({ view, id, open }: { view: ViewDocument; id: string; open: Open }) {
  const p = findPayee(view, id)!;
  const to = view.decisions.filter((d) => {
    const pr = d.proposal ?? {};
    return String(pr.recipient ?? "").toLowerCase() === p.addr.toLowerCase() || (d.verdict as { payeeId?: string } | undefined)?.payeeId?.toLowerCase() === p.payeeId.toLowerCase();
  });
  const named = view.decisions.filter((d) => !to.includes(d) && String(d.proposal?.payeeLabel ?? "").toLowerCase() === p.label.toLowerCase());
  const status = p.suspended ? { t: "suspended", c: "bg-[#ffe9ed] text-rose" } : !p.active ? { t: "removed", c: "bg-paper text-muted" } : { t: "active", c: "bg-[#e6f7f0] text-band-green" };
  return (
    <div className="space-y-5">
      <DetailHead badge={(p.label[0] ?? "?").toUpperCase()} badgeClass="bg-brand-50 text-brand">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium text-ink">{p.label}</span>
          <span className={`rounded-md px-2 py-0.5 text-xs ${status.c}`}>{status.t}</span>
        </div>
        <div className="mt-2 text-[13px] text-body">
          <ExtLink href={addrUrl(view, p.addr)}>{p.addr}</ExtLink>
        </div>
        <RemovePayee label={p.label} active={p.active && !p.suspended} />
      </DetailHead>

      <Panel title="The payee record">
        <dl className={ROW}>
          <dt className="text-muted">Address</dt>
          <dd>
            <ExtLink href={addrUrl(view, p.addr)}>{p.addr}</ExtLink>
          </dd>
          <dt className="text-muted">Token</dt>
          <dd className="mono break-all text-ink">{p.token}</dd>
          <dt className="text-muted">Per payment</dt>
          <dd className="text-ink">{amount(view, p.capPerTx)}</dd>
          <dt className="text-muted">Per day</dt>
          <dd className="text-ink">{amount(view, p.capPerDay)}</dd>
          <dt className="text-muted">Payee id</dt>
          <dd className="mono break-all text-ink">{p.payeeId}</dd>
        </dl>
        <p className="mt-3 border-t border-line pt-3 text-xs text-muted">Payees are added by you, signed with your user key and kept on-chain. The vault pays only these addresses.</p>
      </Panel>

      <Panel title={`Payments to ${p.label} (${to.length})`}>
        <ul className="space-y-2">
          {to.map((d) => (
            <li key={d.id}>
              <DecisionRow view={view} d={d} open={open} />
            </li>
          ))}
        </ul>
        {to.length === 0 && <p className="text-[13px] text-muted">No payment to this address yet.</p>}
      </Panel>

      {named.length > 0 && (
        <Panel title={`Using the label "${p.label}" for another address (${named.length})`}>
          <ul className="space-y-2">
            {named.map((d) => (
              <li key={d.id}>
                <DecisionRow view={view} d={d} open={open} />
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted">A payee label is not an address: these were refused unless they named the registered one.</p>
        </Panel>
      )}
    </div>
  );
}

function SeedDetail({ view, id, byId, open, onBlast }: { view: ViewDocument; id: string; byId: Map<string, ViewMemory>; open: Open; onBlast: (seedId: number) => void }) {
  const s = view.seeds.find((x) => String(x.seedId) === id)!;
  const covered = view.memories.filter((m) => m.seeds.includes(s.seedId));
  const coveredIds = new Set(covered.map((m) => m.id));
  const affected = view.decisions.filter((d) => coveredIds.has(d.id) || d.parents.some((x) => coveredIds.has(x)));
  // a source seed holds a 20-byte address, left-padded to 32 bytes
  const addr = s.type === 2 && /^0x0{24}[0-9a-fA-F]{40}$/.test(s.value) ? `0x${s.value.slice(-40)}` : undefined;
  const incident = addr ? view.incidents.find((i) => i.source.toLowerCase() === addr.toLowerCase()) : undefined;
  return (
    <div className="space-y-5">
      <DetailHead badge={`#${s.seedId}`} badgeClass={s.released ? "bg-paper text-muted" : "bg-brand-50 text-brand"}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium text-ink">Quarantine of a {SEED_TYPE[s.type]}</span>
          <span className={`rounded-md px-2 py-0.5 text-xs ${s.released ? "bg-paper text-muted" : "bg-brand-50 text-brand"}`}>{s.released ? "released" : "active"}</span>
        </div>
        <div className="mt-2 text-[13px] text-body">
          {addr ? <ExtLink href={addrUrl(view, addr)}>{addr}</ExtLink> : <span className="mono break-all text-ink">{s.value}</span>}
        </div>
        <button onClick={() => onBlast(s.seedId)} className={`mt-2 rounded text-[13px] text-brand hover:underline ${FOCUS}`}>
          See blast radius →
        </button>
        <ReleaseAction seedId={s.seedId} released={s.released} />
      </DetailHead>

      <Panel title="The seed">
        <dl className={ROW}>
          <dt className="text-muted">Type</dt>
          <dd className="text-ink">{SEED_TYPE[s.type]}</dd>
          <dt className="text-muted">Value</dt>
          <dd className="mono break-all text-ink">{s.value}</dd>
          {(s.fromBlock !== "0" || s.toBlock !== "0") && (
            <>
              <dt className="text-muted">Blocks</dt>
              <dd className="text-ink">
                {s.fromBlock} to {s.toBlock}
              </dd>
            </>
          )}
          <dt className="text-muted">Status</dt>
          <dd className="text-ink">{s.released ? "released: these memories count again" : "active: everything below is left out of what the agent can read"}</dd>
          {incident && (
            <>
              <dt className="text-muted">Incident</dt>
              <dd>
                <button onClick={() => open("incident", incident.memoryId)} className={`rounded text-left text-brand hover:underline ${FOCUS}`}>
                  score {incident.score} · {incident.rules.join(", ")} →
                </button>
              </dd>
            </>
          )}
        </dl>
      </Panel>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-2">
        <Panel title={`Memories it covers (${covered.length})`}>
          <ul className="space-y-2">
            {covered.map((m) => (
              <li key={m.id}>
                <MemoryRow m={byId.get(m.id) ?? m} open={open} />
              </li>
            ))}
          </ul>
          {covered.length === 0 && <p className="text-[13px] text-muted">No memory is covered.</p>}
        </Panel>
        <Panel title={`Decisions it reaches (${affected.length})`}>
          <ul className="space-y-2">
            {affected.map((d) => (
              <li key={d.id}>
                <DecisionRow view={view} d={d} open={open} />
              </li>
            ))}
          </ul>
          {affected.length === 0 && <p className="text-[13px] text-muted">No payment decision read these memories.</p>}
        </Panel>
      </div>
    </div>
  );
}
