import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createPublicClient, formatEther, getAddress, http, isAddressEqual, keccak256, toHex, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/*
 * A stand-in for the hosted Tyrell service, implementing the contract the web app is built to
 * (apps/web/lib/service.ts): bearer token + X-Tyrell-Owner on every call, accounts scoped to their owner.
 * Activation reads LaneRegistry.owner() and the four lane keys from the chain, as the real service must.
 * The view of an active account is the local-chain recording with this account's contracts, so the console
 * renders real-looking data and /api/view's owner check runs against the chain.
 */

export const SERVICE_TOKEN = "fake-service-token-0123456789abcdef"; // key-scan: allow (test-only value)

export interface Call {
  method: string;
  path: string;
  owner?: string;
  body?: Record<string, unknown>;
}

interface Acc {
  id: string;
  owner: Address;
  mode: "hosted" | "linked";
  chainId: number;
  status: "draft" | "active" | "archived";
  acct: `0x${string}`;
  addresses: Record<"user" | "agent" | "wallet" | "control" | "submitter" | "signer", Address>;
  deployment?: Record<string, unknown>;
  link?: { url: string; token: string };
}

const registryAbi = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "activeKey", stateMutability: "view", inputs: [{ type: "uint8" }], outputs: [{ type: "address" }] },
] as const;

/** The address the fake QIE ID landlord.qie resolves to. */
export const FAKE_LANDLORD = "0x00000000000000000000000000000000000000Ad" as Address;

export interface FakeService {
  url: string;
  calls: Call[];
  accounts: Acc[];
  /** Pretend this owner already has an active account on `deployment` (the view's contracts). */
  seed(owner: Address, deployment: Record<string, unknown>, mode?: "hosted" | "linked"): string;
  close(): void;
}

export async function startFakeService(chainUrl: string): Promise<FakeService> {
  const snapshot = JSON.parse(readFileSync(join(__dirname, "fixtures/snapshot-local.json"), "utf8")) as Record<string, unknown>;
  const pub = createPublicClient({ transport: http(chainUrl) });
  const calls: Call[] = [];
  const accounts: Acc[] = [];
  let n = 0;
  const newAccount = (owner: Address, chainId: number, mode: Acc["mode"]): Acc => {
    const key = () => privateKeyToAccount(generatePrivateKey()).address;
    const a: Acc = {
      id: `acc_${++n}`,
      owner,
      mode,
      chainId,
      status: "draft",
      acct: keccak256(toHex(`fake-acct-${n}`)),
      addresses: { user: key(), agent: key(), wallet: key(), control: key(), submitter: key(), signer: key() },
    };
    accounts.push(a);
    return a;
  };
  const pub_ = (a: Acc) => ({ id: a.id, mode: a.mode, chainId: a.chainId, status: a.status, acct: a.acct, addresses: a.addresses, ...(a.deployment ? { deployment: a.deployment } : {}) });
  const view = (a: Acc) => ({ ...snapshot, chainId: a.chainId, contracts: { ...(snapshot.contracts as object), ...(a.deployment ?? {}) } });

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const send = (status: number, j: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(j));
      try {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        const ownerH = req.headers["x-tyrell-owner"];
        calls.push({ method: req.method!, path: req.url!, ...(typeof ownerH === "string" ? { owner: ownerH } : {}), ...(body ? { body } : {}) });
        if (req.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) return send(401, { error: "bad service token" });
        if (typeof ownerH !== "string") return send(400, { error: "no owner" });
        const owner = getAddress(ownerH);
        const mine = accounts.filter((a) => isAddressEqual(a.owner, owner));
        const path = req.url!.split("?")[0]!;
        if (req.method === "GET" && path === "/v1/me") return send(200, { accounts: mine.map(pub_) });
        if (req.headers["content-type"] !== "application/json") return send(415, { error: "send JSON" });
        if (req.method === "POST" && path === "/v1/accounts") {
          const a = newAccount(owner, Number(body?.chainId), "hosted");
          return send(201, { id: a.id, chainId: a.chainId, acct: a.acct, addresses: a.addresses });
        }
        if (req.method === "POST" && path === "/v1/accounts/link") {
          const a = newAccount(owner, 31337, "linked");
          a.status = "active";
          a.link = { url: String(body?.url), token: String(body?.token) };
          a.deployment = (snapshot.contracts ?? {}) as Record<string, unknown>;
          return send(200, pub_(a));
        }
        const m = /^\/v1\/accounts\/([^/]+)\/(.+)$/.exec(path);
        const a = m ? mine.find((x) => x.id === m[1]) : undefined;
        if (!m || !a) return send(404, { error: "no such account" });
        const what = `${req.method} ${m[2]}`;
        if (what === "POST delete") {
          if (a.status !== "draft") return send(409, { error: "only an unfinished account can be deleted" });
          accounts.splice(accounts.indexOf(a), 1);
          return send(200, { ok: true });
        }
        if (what === "POST activate") {
          const d = body?.deployment as Record<string, Address>;
          const regOwner = await pub.readContract({ address: d.laneRegistry, abi: registryAbi, functionName: "owner" });
          const detail: string[] = [];
          if (!isAddressEqual(regOwner, owner)) detail.push("LaneRegistry is not owned by this wallet");
          for (const [lane, role] of [[1, "user"], [2, "agent"], [3, "wallet"], [4, "control"]] as const) {
            const k = await pub.readContract({ address: d.laneRegistry, abi: registryAbi, functionName: "activeKey", args: [lane] });
            if (!isAddressEqual(k, a.addresses[role])) detail.push(`the ${role} lane key is not registered`);
          }
          if (detail.length) return send(422, { error: "the deployment does not match this account", detail });
          a.deployment = d;
          a.status = "active";
          return send(200, pub_(a));
        }
        if (a.status !== "active") return send(409, { error: "the account is not active yet" });
        if (what === "GET view") return send(200, view(a));
        if (what === "GET balance") {
          const bal = async (x: Address) => formatEther(await pub.getBalance({ address: x }));
          const sub = await bal(a.addresses.submitter);
          const sig = await bal(a.addresses.signer);
          return send(200, { submitter: { address: a.addresses.submitter, qie: sub }, signer: { address: a.addresses.signer, qie: sig }, low: Number(sub) < 0.01 || Number(sig) < 0.01 });
        }
        if (what === "POST say") return send(200, { memoryId: "0x01" + "a".repeat(30) });
        // QIE ID: landlord.qie resolves (both ways) to a fixed address; anything else does not resolve
        if (what === "POST resolve") {
          const n = String(body?.qieId ?? "").toLowerCase().replace(/(\.qie)?$/, ".qie");
          return n === "landlord.qie" ? send(200, { name: n, address: FAKE_LANDLORD }) : send(422, { error: `${n} does not resolve to an address` });
        }
        if (what === "POST payees") return send(200, { ok: true });
        if (what.startsWith("POST removepayee/")) return send(200, { ok: true });
        if (what === "POST steward") {
          if (body?.message === "no ai") return send(503, { error: "steward: no model configured" });
          const decisions = (snapshot.decisions as Array<{ id: string; verdict: unknown }>).slice(-1);
          return send(200, { reply: "I proposed this month's rent to the landlord.", decisions: decisions.map((d) => ({ id: d.id, verdict: d.verdict })) });
        }
        if (what === "POST quarantine") return send(200, body?.preview ? { preview: { memories: 3, decisions: 1, payments: 1 } } : { seedId: 7 });
        if (what === "POST release") return send(200, { ok: true });
        return send(404, { error: `unknown ${what}` });
      } catch (e) {
        send(500, { error: (e as Error).message });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    calls,
    accounts,
    seed(owner, deployment, mode = "hosted") {
      const a = newAccount(owner, 31337, mode);
      a.deployment = deployment;
      a.status = "active";
      return a.id;
    },
    close: () => server.close(),
  };
}
