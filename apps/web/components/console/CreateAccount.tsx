"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { createPublicClient, createWalletClient, custom, erc20Abi, formatEther, getAddress, parseEther, parseUnits, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { noFillTransaction } from "@/components/wallet/OwnerPanel";
import { service, type Account, type Deployment } from "@/lib/account";
import { CHAINS, chainName, errText, useWallet } from "@/lib/wallet";
import { short } from "@/lib/view";

/*
 * "Create your Tyrell account", shown in the console to a signed-in wallet that has no account yet. Two ways:
 *  - in the app (hosted): the Tyrell service makes the account's working keys; the wallet deploys the four
 *    contracts (as contracts/script/Deploy.s.sol does), registers the lane keys, sets the vault's daily cap,
 *    funds the service's gas addresses for this account, and the service starts the account;
 *  - on your computer (self-hosted, the CLI): instructions, and a form to link control's view API.
 * Progress is kept in localStorage and checked against the chain, so a refresh resumes where it stopped and
 * nothing is sent twice.
 */

/** QUSDC, the vault's token on QIE mainnet (other chains get a test token, as Deploy.s.sol does). */
const QUSDC: Address = "0x3F43DA82eC9A4f5285F10FaF1F26EcA7319E5DA5";
const LANES: Array<[number, "user" | "agent" | "wallet" | "control"]> = [
  [1, "user"],
  [2, "agent"],
  [3, "wallet"],
  [4, "control"],
];
const SUPPORTED = [1990, 1983, 31337];

interface Progress {
  draftId?: string;
  chainId?: number;
  acct?: Hex;
  addresses?: Account["addresses"];
  deployed?: Partial<Deployment>;
  keys?: boolean;
  cap?: boolean;
  topup?: boolean;
}

const storeKey = (owner: Address) => `tyrell.account.${owner.toLowerCase()}`;
const load = (owner: Address): Progress => {
  try {
    return JSON.parse(localStorage.getItem(storeKey(owner)) ?? "{}") as Progress;
  } catch {
    return {};
  }
};

const card = "mx-auto max-w-[640px] rounded-xl border border-line bg-white p-6 sm:p-8";
const field = "mt-1 w-full rounded-md border border-line bg-white px-2.5 py-1.5 text-sm text-ink outline-none focus:border-brand";
const primary = "rounded-xl bg-brand px-5 py-2.5 text-[15px] font-medium text-white transition-colors hover:bg-brand-deep disabled:opacity-60";

export function CreateAccount({ owner, accounts, onDone, signOut }: { owner: Address; accounts: Account[]; onDone: () => void; signOut: () => void }) {
  const draft = accounts.find((a) => a.status === "draft" && a.mode === "hosted");
  const [path, setPath] = useState<"choose" | "hosted" | "cli">(draft ? "hosted" : "choose");
  return (
    <div className="space-y-5">
      {path === "choose" && (
        <section className={card}>
          <h2 className="text-[20px] font-medium tracking-[-0.01em] text-ink">Create your Tyrell account</h2>
          <p className="mt-2 text-[14px] leading-relaxed text-body">
            Your wallet <span className="mono">{short(owner, 4)}</span> has no Tyrell account yet. Your account is your own set of contracts on QIE, owned by this wallet. Choose how you want to run it:
          </p>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            <button onClick={() => setPath("hosted")} className="rounded-xl border border-line bg-white p-5 text-left transition-colors hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-brand">
              <span className="block text-[15px] font-medium text-ink">Use Tyrell in the app</span>
              <span className="mt-1.5 block text-[13px] leading-relaxed text-body">The Tyrell service runs your sentinel and payments around the clock. It holds your account&apos;s working keys; your wallet owns everything and can revoke any key.</span>
              <span className="mt-3 inline-block text-[13px] text-brand">Set up in the app →</span>
            </button>
            <button onClick={() => setPath("cli")} className="rounded-xl border border-line bg-white p-5 text-left transition-colors hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-brand">
              <span className="block text-[15px] font-medium text-ink">Use the CLI on my computer</span>
              <span className="mt-1.5 block text-[13px] leading-relaxed text-body">Run Tyrell yourself. Your keys never leave your machine. You can link it here to see it in this console.</span>
              <span className="mt-3 inline-block text-[13px] text-brand">Self-host with the CLI →</span>
            </button>
          </div>
          <p className="mt-6 border-t border-line pt-4 text-[13px] text-body">
            You pay your own gas in QIE, a few cents in all.{" "}
            <Link href="/playground/recorded" className="text-brand hover:underline">
              See a recorded run first →
            </Link>{" "}
            <button onClick={signOut} className="ml-2 text-muted hover:text-ink">
              Sign out
            </button>
          </p>
        </section>
      )}
      {path === "hosted" && <Hosted owner={owner} draft={draft} onDone={onDone} back={() => setPath("choose")} />}
      {path === "cli" && <SelfHosted onDone={onDone} back={() => setPath("choose")} />}
    </div>
  );
}

type StepId = "keys" | "deploy" | "lanes" | "cap" | "topup" | "start";
const STEPS: Array<[StepId, string, string]> = [
  ["keys", "Create your account's working keys", "The Tyrell service makes them and keeps them encrypted. Nothing to sign."],
  ["deploy", "Deploy your contracts", "Four contracts, owned by your wallet: one confirmation each."],
  ["lanes", "Register the four lane keys", "Your wallet tells the contracts which keys may write for you: four confirmations."],
  ["cap", "Set the vault's daily cap", "The most the vault can ever pay in one day, whatever happens."],
  ["topup", "Fund your account's gas", "QIE for recording memories and sending payments, from your wallet."],
  ["start", "Start your account", "The service checks everything on-chain and starts your sentinel."],
];

function Hosted({ owner, draft, onDone, back }: { owner: Address; draft?: Account; onDone: () => void; back: () => void }) {
  const w = useWallet();
  const [p, setP] = useState<Progress>({});
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState("");
  const [err, setErr] = useState("");
  const [capUnits, setCapUnits] = useState("5");
  const [gasEach, setGasEach] = useState("0.02");
  const [walletQie, setWalletQie] = useState<string>();

  // resume: this browser's progress, else the service's draft
  useEffect(() => {
    const saved = load(owner);
    if (!saved.draftId && draft) Object.assign(saved, { draftId: draft.id, chainId: draft.chainId, acct: draft.acct, addresses: draft.addresses });
    setP(saved);
  }, [owner, draft]);
  const save = (next: Progress) => {
    setP(next);
    localStorage.setItem(storeKey(owner), JSON.stringify(next));
  };

  const chainId = p.chainId ?? (w.chainId && SUPPORTED.includes(w.chainId) ? w.chainId : 1990);
  const deployedAll = Boolean(p.deployed?.laneRegistry && p.deployed.memoryAnchor && p.deployed.tyrellLedger && p.deployed.guardedVault && p.deployed.token && p.deployed.startBlock !== undefined);
  const next: StepId = !p.draftId ? "keys" : !deployedAll ? "deploy" : !p.keys ? "lanes" : !p.cap ? "cap" : !p.topup ? "topup" : "start";

  const pc = useMemo(() => (w.wallet ? createPublicClient({ transport: custom(w.wallet.provider) }) : undefined), [w.wallet]);
  useEffect(() => {
    if (!pc || !w.account || w.chainId !== chainId) return setWalletQie(undefined);
    let alive = true;
    void pc.getBalance({ address: w.account }).then((b) => alive && setWalletQie(formatEther(b))).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pc, w.account, w.chainId, chainId, next]);

  /** Every send: the wallet on this account's chain, the noFillTransaction guard, then the receipt. */
  const tx = async (label: string, send: (wc: ReturnType<typeof createWalletClient>) => Promise<Hex>) => {
    if (!w.wallet || !w.account || !pc) throw new Error("Connect your wallet first.");
    if (w.chainId !== chainId) {
      setState(`Switching your wallet to ${chainName(chainId)}…`);
      await w.switchTo(chainId);
    }
    const wc = createWalletClient({ account: w.account, transport: custom(noFillTransaction(w.wallet.provider)) });
    setState(`${label}: confirm in your wallet…`);
    const hash = await send(wc);
    setState(`${label}: waiting for the block…`);
    const rc = await pc.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${label} failed on-chain, so nothing changed. You can try again.`);
    return rc;
  };

  const run = async () => {
    setBusy(true);
    setErr("");
    try {
      if (!w.account || !isOwner(w.account, owner)) throw new Error(`Connect the wallet you signed in with (${short(owner, 4)}).`);
      let cur = { ...p };
      if (next === "keys") {
        setState("Creating your account's working keys…");
        const d = await service<{ id: string; acct: Hex; addresses: NonNullable<Account["addresses"]> }>("accounts", "POST", { chainId });
        save({ draftId: d.id, chainId, acct: d.acct, addresses: d.addresses });
        return setState("");
      }
      if (!cur.addresses || !cur.acct) throw new Error("The service did not return this account's keys. Start again.");
      const a = cur.addresses;
      if (next === "deploy") {
        const art = (await import("@/lib/playground/artifacts.json")).default as unknown as Record<string, { abi: Abi; bytecode: Hex }>;
        const dep: Partial<Deployment> = { ...cur.deployed };
        const deploy = async (name: string, args: unknown[]) => {
          const rc = await tx(`Deploy ${name}`, (wc) => wc.deployContract({ abi: art[name]!.abi, bytecode: art[name]!.bytecode, args, account: w.account!, chain: null }));
          if (!rc.contractAddress) throw new Error(`${name} has no address in its receipt.`);
          if (dep.startBlock === undefined) dep.startBlock = Number(rc.blockNumber);
          return getAddress(rc.contractAddress);
        };
        // saved after every contract, so a refresh never deploys one twice
        const keep = () => save((cur = { ...cur, deployed: { ...dep } }));
        if (!dep.laneRegistry) {
          dep.laneRegistry = await deploy("LaneRegistry", [owner]);
          keep();
        }
        if (!dep.memoryAnchor) {
          dep.memoryAnchor = await deploy("MemoryAnchor", [owner, dep.laneRegistry, cur.acct, a.submitter]);
          keep();
        }
        if (!dep.tyrellLedger) {
          dep.tyrellLedger = await deploy("TyrellLedger", [dep.laneRegistry]);
          keep();
        }
        if (!dep.guardedVault) {
          dep.guardedVault = await deploy("GuardedVault", [owner, dep.tyrellLedger, a.signer, zeroAddress]);
          keep();
        }
        if (!dep.token) {
          dep.token = chainId === 1990 ? QUSDC : await deploy("TyrellTestUSD", [owner]);
          keep();
        }
        return setState("");
      }
      const d = cur.deployed as Deployment;
      if (next === "lanes") {
        const registryAbi = [
          { type: "function", name: "activeKey", stateMutability: "view", inputs: [{ type: "uint8" }], outputs: [{ type: "address" }] },
          { type: "function", name: "addLaneKey", stateMutability: "nonpayable", inputs: [{ type: "uint8" }, { type: "address" }], outputs: [] },
        ] as const;
        for (const [lane, role] of LANES) {
          const active = await pc!.readContract({ address: d.laneRegistry, abi: registryAbi, functionName: "activeKey", args: [lane] });
          if (isOwner(active, a[role])) continue;
          if (active !== zeroAddress) throw new Error(`The ${role} lane already has another key (${short(active)}). Replace it from the Account tab.`);
          await tx(`Register the ${role} key`, (wc) => wc.writeContract({ address: d.laneRegistry, abi: registryAbi, functionName: "addLaneKey", args: [lane, a[role]], account: w.account!, chain: null }));
        }
        save({ ...cur, keys: true });
      } else if (next === "cap") {
        const vaultAbi = [
          { type: "function", name: "globalDailyCap", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
          { type: "function", name: "setGlobalDailyCap", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
        ] as const;
        if (!/^\d{1,9}(\.\d{1,6})?$/.test(capUnits) || Number(capUnits) <= 0) throw new Error("Enter the daily cap as an amount, like 5.");
        const decimals = await pc!.readContract({ address: d.token, abi: erc20Abi, functionName: "decimals" });
        const cap = parseUnits(capUnits, decimals);
        const now = await pc!.readContract({ address: d.guardedVault, abi: vaultAbi, functionName: "globalDailyCap", args: [d.token] });
        if (now !== cap) await tx("Set the daily cap", (wc) => wc.writeContract({ address: d.guardedVault, abi: vaultAbi, functionName: "setGlobalDailyCap", args: [d.token, cap], account: w.account!, chain: null }));
        save({ ...cur, cap: true });
      } else if (next === "topup") {
        if (!/^\d{1,4}(\.\d{1,18})?$/.test(gasEach) || Number(gasEach) <= 0) throw new Error("Enter the QIE to send to each address, like 0.02.");
        const want = parseEther(gasEach);
        for (const role of ["submitter", "signer"] as const) {
          const have = await pc!.getBalance({ address: a[role] });
          if (have >= want) continue;
          await tx(`Send QIE to the ${role}`, (wc) => wc.sendTransaction({ to: a[role], value: want - have, account: w.account!, chain: null }));
        }
        save({ ...cur, topup: true });
      } else if (next === "start") {
        setState("Starting your account…");
        await service(`accounts/${cur.draftId}/activate`, "POST", { deployment: d });
        localStorage.removeItem(storeKey(owner));
        setState("");
        onDone();
        return;
      }
      setState("");
    } catch (e) {
      setErr(errText(e));
      setState("");
    } finally {
      setBusy(false);
    }
  };

  /** Throw away the unfinished account (the service deletes the draft and its keys). */
  const startOver = async () => {
    setBusy(true);
    setErr("");
    try {
      if (p.draftId) await service(`accounts/${p.draftId}/delete`, "POST", {});
      localStorage.removeItem(storeKey(owner));
      setP({});
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const idx = STEPS.findIndex((s) => s[0] === next);
  const buttonText: Record<StepId, string> = {
    keys: "Create the keys",
    deploy: p.deployed?.laneRegistry ? "Continue deploying" : "Deploy the contracts",
    lanes: "Register the keys",
    cap: "Set the cap",
    topup: "Send the QIE",
    start: "Start my account",
  };
  const explorer = CHAINS[chainId]?.explorer;
  return (
    <section className={card}>
      <button onClick={back} className="mb-4 rounded text-sm text-brand hover:underline">
        ← Two ways to use Tyrell
      </button>
      <h2 className="text-[20px] font-medium tracking-[-0.01em] text-ink">Set up Tyrell in the app</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-body">
        On {chainName(chainId)}. Your wallet signs every step; nothing moves without your confirmation. You can leave and come back: this page picks up where it stopped.
      </p>
      <ol className="mt-5 divide-y divide-line">
        {STEPS.map(([id, title, sub], i) => {
          const done = i < idx;
          const now = i === idx;
          return (
            <li key={id} className="flex gap-3 py-3">
              <span className={`mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[12px] ${done ? "bg-band-green text-white" : now ? "bg-brand text-white" : "bg-paper text-muted"}`}>{done ? "✓" : i + 1}</span>
              <span className="min-w-0 flex-1">
                <span className={`block text-[15px] ${now ? "font-medium text-ink" : done ? "text-ink" : "text-muted"}`}>{title}</span>
                <span className="block text-[13px] leading-relaxed text-body">{sub}</span>
                {id === "keys" && done && p.addresses && (
                  <span className="mono mt-1 block text-[12px] text-muted">
                    user {short(p.addresses.user, 3)} · agent {short(p.addresses.agent, 3)} · wallet {short(p.addresses.wallet, 3)} · control {short(p.addresses.control, 3)}
                  </span>
                )}
                {id === "deploy" && (done || now) && p.deployed?.laneRegistry && (
                  <span className="mono mt-1 block text-[12px] text-muted">
                    {(["laneRegistry", "memoryAnchor", "tyrellLedger", "guardedVault"] as const)
                      .filter((k) => p.deployed?.[k])
                      .map((k) => (
                        <span key={k} className="mr-2 inline-block">
                          {k}{" "}
                          {explorer ? (
                            <a className="text-brand hover:underline" href={`${explorer}/address/${p.deployed![k]}`} target="_blank" rel="noreferrer">
                              {short(p.deployed![k]!, 3)}
                            </a>
                          ) : (
                            short(p.deployed![k]!, 3)
                          )}
                        </span>
                      ))}
                  </span>
                )}
                {id === "cap" && now && (
                  <label className="mt-2 block max-w-[240px] text-[13px] text-body">
                    Daily cap ({chainId === 1990 ? "QUSDC" : "test dollars"})
                    <input value={capUnits} onChange={(e) => setCapUnits(e.target.value.trim())} inputMode="decimal" className={field} aria-label="Daily cap" />
                  </label>
                )}
                {id === "topup" && now && p.addresses && (
                  <span className="mt-2 block text-[13px] text-body">
                    <label className="block max-w-[240px]">
                      QIE for each of the two gas addresses
                      <input value={gasEach} onChange={(e) => setGasEach(e.target.value.trim())} inputMode="decimal" className={field} aria-label="QIE for each address" />
                    </label>
                    <span className="mono mt-1 block text-[12px] text-muted">
                      submitter {short(p.addresses.submitter, 3)} · signer {short(p.addresses.signer, 3)}
                      {walletQie !== undefined ? ` · your wallet has ${Number(walletQie).toFixed(4)} QIE` : ""}
                    </span>
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {!w.account ? (
          <button onClick={() => w.openSheet()} className={primary}>
            Connect wallet
          </button>
        ) : (
          <button onClick={run} disabled={busy} className={primary}>
            {busy ? "Working…" : buttonText[next]}
          </button>
        )}
        {state && <span className="text-[13px] text-body">{state}</span>}
      </div>
      {err && <p className="mt-3 whitespace-pre-line rounded-lg bg-[#ffe9ed] px-3 py-2 text-[13px] text-rose">{err}</p>}
      {p.draftId && !busy && (
        <p className="mt-5 border-t border-line pt-4 text-[13px] text-body">
          Want to start again?{" "}
          <button onClick={startOver} className="text-muted underline hover:text-ink">
            Discard this setup
          </button>{" "}
          (contracts already deployed stay on-chain, unused).
        </p>
      )}
    </section>
  );
}

function SelfHosted({ onDone, back }: { onDone: () => void; back: () => void }) {
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const link = async () => {
    setBusy(true);
    setErr("");
    try {
      await service("link", "POST", { url: url.trim(), token: token.trim() });
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={card}>
      <button onClick={back} className="mb-4 rounded text-sm text-brand hover:underline">
        ← Two ways to use Tyrell
      </button>
      <h2 className="text-[20px] font-medium tracking-[-0.01em] text-ink">Run Tyrell on your computer</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-body">With the CLI, every key stays on your machine. You need Node.js 22 and pnpm.</p>
      <pre className="mono mt-4 overflow-x-auto rounded-lg bg-paper px-4 py-3 text-[12.5px] leading-relaxed text-ink">{`git clone https://github.com/linoxbt/Tyrell-.git tyrell && cd tyrell
pnpm install
pnpm tyrell setup --network mainnet --new-passphrase
pnpm tyrell deploy --owner <this wallet> --account <deployer>
pnpm tyrell control start`}</pre>
      <p className="mt-3 text-[13px] text-body">
        The full steps are in the{" "}
        <Link href="/docs/guides/deploy-on-qie" className="text-brand hover:underline">
          deploy guide
        </Link>
        .
      </p>
      <div className="mt-6 border-t border-line pt-5">
        <h3 className="text-[15px] font-medium text-ink">See it in this console</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-body">
          Expose control&apos;s view API through a tunnel (list its host in <span className="mono">TYRELL_API_HOSTS</span>), then link it. The console shows it only to this wallet, the deployment&apos;s on-chain owner.
        </p>
        <label className="mt-3 block text-[13px] text-body">
          View API URL
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-tunnel.example" className={field} aria-label="View API URL" />
        </label>
        <label className="mt-3 block text-[13px] text-body">
          Token (TYRELL_HOME/api-token)
          <input value={token} onChange={(e) => setToken(e.target.value)} type="password" autoComplete="off" className={field} aria-label="View API token" />
        </label>
        <button onClick={link} disabled={busy || !url || !token} className={`${primary} mt-4`}>
          {busy ? "Linking…" : "Link my Tyrell"}
        </button>
        {err && <p className="mt-3 whitespace-pre-line rounded-lg bg-[#ffe9ed] px-3 py-2 text-[13px] text-rose">{err}</p>}
      </div>
    </section>
  );
}

const isOwner = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
