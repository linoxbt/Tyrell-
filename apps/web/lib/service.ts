import { getAddress, isAddress, type Address } from "viem";

/*
 * The hosted Tyrell service, server side only. The browser never calls it: our API routes do, after the
 * Sign-In with Ethereum session has been checked, and they name the signed-in wallet in X-Tyrell-Owner.
 * The service trusts that header only because the request carries TYRELL_SERVICE_TOKEN, which never leaves
 * this server.
 *   TYRELL_SERVICE_URL     base URL of the service (https://…)
 *   TYRELL_SERVICE_TOKEN   its bearer credential
 */

export interface ServiceAccount {
  id: string;
  mode: "hosted" | "linked";
  chainId: number;
  status: "draft" | "active";
  acct?: `0x${string}`;
  deployment?: { laneRegistry: Address; memoryAnchor: Address; tyrellLedger: Address; guardedVault: Address; token: Address; startBlock: number };
  addresses?: Record<"user" | "agent" | "wallet" | "control" | "submitter" | "signer", Address>;
}

export interface ServiceResult {
  status: number;
  /** The parsed JSON body, or {error} when the service sent none. */
  json: Record<string, unknown>;
}

export const serviceConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => Boolean(env.TYRELL_SERVICE_URL && env.TYRELL_SERVICE_TOKEN);

/** One call to the service on behalf of `owner` (a checked session's address). Never throws. */
export async function serviceFetch(owner: Address, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 20_000, env: NodeJS.ProcessEnv = process.env, clientIp?: string): Promise<ServiceResult> {
  const base = env.TYRELL_SERVICE_URL;
  const token = env.TYRELL_SERVICE_TOKEN;
  if (!base || !token) return { status: 404, json: { error: "no-service" } };
  let r: Response;
  try {
    r = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      method,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      // every call is JSON, GETs included; the caller's IP is passed on for the service's rate limits
      headers: { authorization: `Bearer ${token}`, "x-tyrell-owner": getAddress(owner), "content-type": "application/json", ...(clientIp ? { "x-tyrell-client-ip": clientIp.slice(0, 64) } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    const timeout = (e as Error).name === "TimeoutError";
    return { status: timeout ? 504 : 502, json: { error: timeout ? "The Tyrell service took too long to answer. Try again." : "The Tyrell service did not answer. Try again in a moment." } };
  }
  let json: Record<string, unknown>;
  try {
    json = (await r.json()) as Record<string, unknown>;
  } catch {
    json = {};
  }
  if (!r.ok) json = { ...json, error: plainError(r.status, json.error, path) };
  return { status: r.status, json };
}

/**
 * A plain sentence for an error. The service answers {error, detail?} with 400/401/403/404/409/413/415/422/
 * 429/502/503; its own message is kept except where a fixed one reads better.
 */
function plainError(status: number, error: unknown, path = ""): string {
  if (status === 429) return "Slow down: too many requests. Try again in a minute.";
  if (status === 503 && /\/steward$/.test(path)) return "The agent's AI isn't configured on the Tyrell service yet.";
  if (typeof error === "string" && error.trim()) return error.trim().slice(0, 500);
  if (status === 401 || status === 403) return "The Tyrell service refused this request.";
  if (status === 404) return "Not found on the Tyrell service.";
  if (status === 409) return "That conflicts with the account's current state.";
  if (status === 413) return "That is too large.";
  if (status === 415) return "The Tyrell service expects JSON.";
  if (status === 422) return "The Tyrell service could not accept that.";
  if (status === 503) return "The Tyrell service is not ready. Try again in a moment.";
  return `The Tyrell service answered ${status}.`;
}

/** The signed-in owner's accounts, or undefined when no service is configured. */
export async function accountsOf(owner: Address, env: NodeJS.ProcessEnv = process.env): Promise<{ status: number; accounts?: ServiceAccount[]; error?: string }> {
  if (!serviceConfigured(env)) return { status: 404, error: "no-service" };
  const r = await serviceFetch(owner, "GET", "/v1/me", undefined, 15_000, env);
  if (r.status !== 200) return { status: r.status, error: String(r.json.error ?? "error") };
  const list = Array.isArray(r.json.accounts) ? (r.json.accounts as ServiceAccount[]) : [];
  return { status: 200, accounts: list };
}

// ---- request validation for the allowlisted routes (the service validates again)

export const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const str = (v: unknown, min: number, max: number) => typeof v === "string" && v.trim().length >= min && v.length <= max;
const addr = (v: unknown) => typeof v === "string" && isAddress(v);
const qieName = (v: unknown) => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,62}(\.qie)?$/i.test(v.trim());
const units = (v: unknown) => typeof v === "string" && /^\d{1,30}(\.\d{1,18})?$/.test(v) && Number(v) > 0;

export function validate(kind: string, b: Record<string, unknown>): string | undefined {
  switch (kind) {
    case "create":
      return Number.isInteger(b.chainId) && (b.chainId as number) > 0 ? undefined : "chainId must be a chain id";
    case "activate": {
      const d = b.deployment as Record<string, unknown> | undefined;
      if (!d || typeof d !== "object") return "deployment is required";
      for (const k of ["laneRegistry", "memoryAnchor", "tyrellLedger", "guardedVault", "token"]) if (!addr(d[k])) return `deployment.${k} must be an address`;
      return Number.isInteger(d.startBlock) && (d.startBlock as number) >= 0 ? undefined : "deployment.startBlock must be a block number";
    }
    case "link": {
      if (!str(b.url, 8, 300) || !/^https:\/\/[^\s]+$/i.test(String(b.url))) return "Enter your control's public view URL, starting with https://.";
      return str(b.token, 16, 200) ? undefined : "Enter the view API token (TYRELL_HOME/api-token).";
    }
    case "say":
      return str(b.text, 1, 2000) ? undefined : "Write an instruction (up to 2,000 characters).";
    case "steward":
      return str(b.message, 1, 2000) ? undefined : "Write a message for your agent (up to 2,000 characters).";
    case "payee":
      if (!str(b.label, 1, 32) || !/^[\x20-\x7e]+$/.test(String(b.label))) return "The label must be 1 to 32 plain characters.";
      if ((b.address === undefined) === (b.qieId === undefined)) return "Give a QIE ID or an address.";
      if (b.address !== undefined && !addr(b.address)) return "That is not an address.";
      if (b.qieId !== undefined && !qieName(b.qieId)) return "That is not a QIE ID (like name.qie).";
      return units(b.capPerTx) && units(b.capPerDay) ? undefined : "Caps must be positive amounts, like 5 or 2.5.";
    case "resolve":
      return qieName(b.qieId) ? undefined : "Enter a QIE ID, like name.qie.";
    case "quarantine":
      if (!["source", "memory"].includes(String(b.type))) return "Quarantine a source or a memory.";
      if (!str(b.value, 1, 200)) return "Say what to quarantine.";
      return b.preview === true || str(b.reason, 1, 500) ? undefined : "Give a reason (it is recorded on-chain).";
    case "release":
      return Number.isInteger(b.seedId) && (b.seedId as number) >= 0 && str(b.reason, 1, 500) ? undefined : "Give the seed and a reason.";
    default:
      return undefined;
  }
}
