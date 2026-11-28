"use client";

import { useCallback, useEffect, useState } from "react";
import type { ViewDocument } from "./view";

/**
 * The console's data, from /api/view (control's live view, served only to the signed-in owner). Polls every
 * `intervalMs` while `enabled` and the tab is visible, and at once when it becomes visible again. `status`
 * is the last HTTP status (401 not signed in, 403 not the owner, 404 no deployment configured).
 */
export function useView(intervalMs = 15_000, enabled = true, account?: string) {
  const [view, setView] = useState<ViewDocument>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState<number>();
  const [nonce, setNonce] = useState(0);
  /** Read the view again now (after an action changed it). */
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) {
      setView(undefined);
      setError("");
      setStatus(undefined);
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const r = await fetch(account ? `/api/view?account=${encodeURIComponent(account)}` : "/api/view", { cache: "no-store" });
        let doc: unknown;
        try {
          doc = await r.json();
        } catch {
          throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
        }
        if (!r.ok) throw Object.assign(new Error((doc as { error?: string })?.error ?? `HTTP ${r.status}`), { status: r.status });
        if (!alive) return;
        setStatus(r.status);
        setView(doc as ViewDocument);
        setError("");
      } catch (e) {
        if (!alive) return;
        const st = (e as { status?: number }).status;
        setStatus(st);
        if (st === 401 || st === 403 || st === 404) setView(undefined);
        setError((e as Error).message);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      if (!alive || document.hidden) return;
      timer = setTimeout(() => void load().then(schedule), intervalMs);
    };
    const onVisible = () => {
      if (!document.hidden) void load().then(schedule);
    };
    void load().then(schedule);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [intervalMs, enabled, account, nonce]);
  return { view, error, status, reload };
}

export type AuthState = { state: "loading" } | { state: "signed-out" } | { state: "unconfigured" } | { state: "signed-in"; address: `0x${string}`; exp: number };

/** Who the server says is signed in (the session cookie), refreshed whenever sign-in or sign-out happens. */
export function useConsoleAuth(): AuthState & { refresh: () => void } {
  const [auth, setAuth] = useState<AuthState>({ state: "loading" });
  const refresh = useCallback(() => {
    void fetch("/api/auth/session", { cache: "no-store" })
      .then(async (r) => {
        if (r.status === 503) return setAuth({ state: "unconfigured" });
        if (!r.ok) return setAuth({ state: "signed-out" });
        const j = (await r.json()) as { address: `0x${string}`; exp: number };
        setAuth({ state: "signed-in", address: j.address, exp: j.exp });
      })
      .catch(() => setAuth({ state: "signed-out" }));
  }, []);
  useEffect(() => {
    refresh();
    window.addEventListener("tyrell:session", refresh);
    return () => window.removeEventListener("tyrell:session", refresh);
  }, [refresh]);
  return { ...auth, refresh };
}

/** The recorded run (public/snapshot.json, a QIE mainnet run): read once, for the playground and the landing page. */
export function useRecording() {
  const [view, setView] = useState<ViewDocument>();
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void fetch("/snapshot.json")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const doc = (await r.json()) as ViewDocument;
        if (alive) setView(doc);
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, []);
  return { view, error };
}
