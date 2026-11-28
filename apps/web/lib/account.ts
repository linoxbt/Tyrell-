"use client";

import { useCallback, useEffect, useState } from "react";
import type { Address } from "viem";

/*
 * The browser's side of the hosted Tyrell service: everything goes through this site's own API routes
 * (/api/service/...), which check the sign-in session and talk to the service server-to-server.
 */

export type Role = "user" | "agent" | "wallet" | "control" | "submitter" | "signer";

export interface Deployment {
  laneRegistry: Address;
  memoryAnchor: Address;
  tyrellLedger: Address;
  guardedVault: Address;
  token: Address;
  startBlock: number;
}

export interface Account {
  id: string;
  mode: "hosted" | "linked";
  chainId: number;
  status: "draft" | "active";
  acct?: `0x${string}`;
  deployment?: Deployment;
  addresses?: Record<Role, Address>;
}

export interface Balance {
  submitter: { address: Address; qie: string };
  signer: { address: Address; qie: string };
  low: boolean;
}

/**
 * Call one of our /api/service routes; throws an Error with a plain message on any failure. The service's
 * `detail` lines (e.g. why activation failed: 422 {error, detail[]}) are appended, one per line.
 */
export async function service<T = Record<string, unknown>>(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api/service/${path}`, {
    method,
    cache: "no-store",
    ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }),
  });
  let j: Record<string, unknown> = {};
  try {
    j = (await r.json()) as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  if (!r.ok) {
    const detail = Array.isArray(j.detail) ? j.detail.filter((d): d is string => typeof d === "string" && d.trim() !== "").slice(0, 12) : typeof j.detail === "string" && j.detail.trim() ? [j.detail] : [];
    const head = typeof j.error === "string" ? j.error : `HTTP ${r.status}`;
    throw Object.assign(new Error([head, ...detail.map((d) => `• ${d}`)].join("\n")), { status: r.status, detail });
  }
  return j as T;
}

export type AccountsState =
  | { state: "loading" }
  | { state: "no-service" }
  | { state: "error"; error: string }
  | { state: "ready"; accounts: Account[] };

/** The signed-in owner's accounts on the hosted service ("no-service" when the site runs without one). */
export function useAccounts(enabled: boolean): AccountsState & { reload: () => void } {
  const [s, setS] = useState<AccountsState>({ state: "loading" });
  const [n, setN] = useState(0);
  const reload = useCallback(() => setN((x) => x + 1), []);
  useEffect(() => {
    if (!enabled) return setS({ state: "loading" });
    let alive = true;
    service<{ accounts?: Account[] }>("me")
      .then((j) => alive && setS({ state: "ready", accounts: Array.isArray(j.accounts) ? j.accounts : [] }))
      .catch((e: Error & { status?: number }) => {
        if (!alive) return;
        if (e.status === 404 && e.message === "no-service") setS({ state: "no-service" });
        else setS({ state: "error", error: e.message });
      });
    return () => {
      alive = false;
    };
  }, [enabled, n]);
  return { ...s, reload };
}
