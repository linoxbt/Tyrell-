"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ActionsProvider } from "@/components/console/Actions";
import { ConsoleApp } from "@/components/console/ConsoleApp";
import { CreateAccount } from "@/components/console/CreateAccount";
import { useAccounts } from "@/lib/account";
import { clearSession, errText, useWallet } from "@/lib/wallet";
import { useConsoleAuth, useView } from "@/lib/useView";
import { short } from "@/lib/view";

/**
 * The console: your own Tyrell account, live, after you sign in with the owner wallet (Sign-In with Ethereum,
 * checked by the server, which serves the view only to LaneRegistry.owner()). With the hosted service, a
 * wallet with no account yet gets "Create your Tyrell account" (in the app, or self-hosted with the CLI).
 * The recorded demo run is on the playground (/playground/recorded), never here.
 */
export default function Console() {
  const auth = useConsoleAuth();
  const signedIn = auth.state === "signed-in";
  const accounts = useAccounts(signedIn);
  const active = accounts.state === "ready" ? accounts.accounts.find((a) => a.status === "active") : undefined;
  // with the hosted service, the view waits for an active account; without it, the single deployment
  const viewEnabled = signedIn && (accounts.state === "no-service" || Boolean(active));
  const { view, error, status, reload } = useView(15_000, viewEnabled, active?.id);

  // the account was archived or removed since the list loaded (the view answers 404): re-read the list, so
  // the console moves on to "Create your Tyrell account" instead of a stale message
  const stale = signedIn && accounts.state === "ready" && Boolean(active) && status === 404;
  const reloadAccounts = accounts.reload;
  useEffect(() => {
    if (stale) reloadAccounts();
  }, [stale, reloadAccounts]);

  const signOut = () => clearSession();
  const headerExtra = signedIn ? (
    <>
      <span className="mono hidden truncate text-xs text-muted lg:inline" title={auth.address}>
        signed in {short(auth.address, 4)}
      </span>
      <button onClick={signOut} className="whitespace-nowrap rounded-lg px-2 py-1 text-xs text-muted transition-colors hover:bg-paper hover:text-ink">
        Sign out
      </button>
    </>
  ) : undefined;

  let gate: React.ReactNode;
  if (auth.state === "loading") gate = <p className="text-muted">Loading…</p>;
  else if (auth.state === "unconfigured") gate = <Notice title="Sign-in is not set up on this server">The console needs a <span className="mono">SESSION_SECRET</span> on the server before anyone can sign in. Meanwhile, the playground has a recorded run.</Notice>;
  else if (!signedIn) gate = <SignInGate />;
  else if (accounts.state === "loading") gate = <p className="text-muted">Loading…</p>;
  else if (accounts.state === "error") gate = <Notice title="The Tyrell service did not answer" signOut={signOut}>{accounts.error} Try again in a moment.</Notice>;
  else if (accounts.state === "ready" && !active) gate = <CreateAccount owner={auth.address} accounts={accounts.accounts} onDone={accounts.reload} signOut={signOut} />;
  else if (stale) gate = <p className="text-muted">Loading…</p>;
  else if (status === 404) gate = <Notice title="Connect your Tyrell" signOut={signOut}>This console shows a Tyrell deployment that you run. Set one up with the CLI, then connect it here; the guide walks through both steps.</Notice>;
  else if (status === 403) gate = <Notice title="This wallet does not own the deployment" signOut={signOut}>You signed in as <span className="mono">{short(auth.address, 6)}</span>, but the deployment this console serves belongs to another wallet. Sign in with its owner wallet.</Notice>;

  const app = <ConsoleApp view={view} {...(error && !view && !gate ? { error } : {})} {...(gate ? { gate } : {})} {...(headerExtra ? { headerExtra } : {})} />;
  // a hosted account can act from the console (the service holds its working keys); a linked one is read-only
  return active?.mode === "hosted" ? (
    <ActionsProvider account={active.id} chainId={active.chainId} reload={reload}>
      {app}
    </ActionsProvider>
  ) : (
    app
  );
}

/** Not signed in: connect a wallet, then one signature (no transaction). */
function SignInGate() {
  const w = useWallet();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => setErr(w.error ?? ""), [w.error]);
  const signIn = async () => {
    setBusy(true);
    setErr("");
    try {
      await w.signIn();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto max-w-[560px] rounded-xl border border-line bg-white p-6 sm:p-8">
      <h2 className="text-[20px] font-medium tracking-[-0.01em] text-ink">Sign in to open your console</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-body">
        The console shows your own Tyrell: memories, decisions, incidents and keys. Sign in with the wallet that owns your deployment. Signing in is one signature, not a transaction, and costs nothing.
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {!w.account ? (
          <button onClick={() => w.openSheet()} className="rounded-xl bg-brand px-5 py-2.5 text-[15px] font-medium text-white transition-colors hover:bg-brand-deep">
            Connect wallet
          </button>
        ) : (
          <>
            <button onClick={signIn} disabled={busy || w.busy === "signing"} className="rounded-xl bg-brand px-5 py-2.5 text-[15px] font-medium text-white transition-colors hover:bg-brand-deep disabled:opacity-60">
              {busy || w.busy === "signing" ? "Check your wallet…" : "Sign in"}
            </button>
            <span className="mono text-xs text-muted">{short(w.account, 4)}</span>
          </>
        )}
      </div>
      {err && <p className="mt-3 rounded-lg bg-[#ffe9ed] px-3 py-2 text-[13px] text-rose">{err}</p>}
      <p className="mt-6 border-t border-line pt-4 text-[13px] text-body">
        Just looking?{" "}
        <Link href="/playground/recorded" className="text-brand hover:underline">
          Explore a recorded run in the playground →
        </Link>
      </p>
    </section>
  );
}

function Notice({ title, children, signOut }: { title: string; children: React.ReactNode; signOut?: () => void }) {
  return (
    <section className="mx-auto max-w-[560px] rounded-xl border border-line bg-white p-6 sm:p-8">
      <h2 className="text-[20px] font-medium tracking-[-0.01em] text-ink">{title}</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-body">{children}</p>
      <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px]">
        <Link href="/start" className="text-brand hover:underline">
          Get started →
        </Link>
        <Link href="/playground/recorded" className="text-brand hover:underline">
          Explore a recorded run →
        </Link>
        {signOut && (
          <button onClick={signOut} className="text-muted hover:text-ink">
            Sign out
          </button>
        )}
      </div>
    </section>
  );
}
