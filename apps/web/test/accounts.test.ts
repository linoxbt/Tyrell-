import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { getAddress, parseEther, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { startAnvil, type BareAnvil } from "../../../test/support/anvil";
import { signSession, SESSION_COOKIE } from "../lib/session";
import { SERVICE_TOKEN, startFakeService, type FakeService } from "./fakeService";
import { ensureBuild, webEnv } from "./nextBuild";

/*
 * The web app as a product for everyone, on the hosted Tyrell service (here a stand-in implementing its
 * contract, test/fakeService.ts), against a real anvil chain:
 *  - a signed-in wallet with no account creates one in the console: the service makes the working keys, the
 *    wallet deploys the four contracts, registers the lane keys, sets the cap, funds gas, and activates;
 *  - the self-hosted path links a control's view API;
 *  - the console's actions call the service for the signed-in wallet only (X-Tyrell-Owner from the session),
 *    refuse when signed out or cross-site, and another wallet cannot see or act on the account.
 * Sessions are set directly (signed with the test SESSION_SECRET); Sign-In with Ethereum itself is covered by
 * t19 and the wallet tests.
 */

const WEB = join(__dirname, "..");
const NEXT = join(WEB, "node_modules/.bin/next");
const DIST = ".next-injected";
const SECRET = "tyrell-web-tests-session-secret-0123456789"; // key-scan: allow (webEnv's test-only secret)
const LINK_TOKEN = "0123456789abcdef0123456789abcdef"; // key-scan: allow (a made-up view-API token for the link form)
const SHOTS = process.env.WEB_SCREENSHOT_DIR;

let chain: BareAnvil;
let svc: FakeService;
let server: ChildProcess | undefined;
let url = "";
let owner: Address;
let other: Address;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

const cookieFor = (a: Address) => signSession({ address: getAddress(a), exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);

beforeAll(async () => {
  chain = await startAnvil();
  owner = getAddress(chain.owner);
  other = getAddress(((await chain.pub.request({ method: "eth_accounts" as never })) as Address[])[1]!);
  svc = await startFakeService(chain.url);
  const env = webEnv(DIST, { NEXT_PUBLIC_WALLET_MODE: "injected" });
  await ensureBuild(DIST, env);
  const port = await freePort();
  server = spawn(NEXT, ["start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: WEB,
    env: { ...env, TYRELL_SERVICE_URL: svc.url, TYRELL_SERVICE_TOKEN: SERVICE_TOKEN, TYRELL_OWNER_RPC_URL: chain.url },
    stdio: "ignore",
  });
  url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${url}/api/auth/session`)).status) break;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}, 600_000);

afterAll(() => {
  server?.kill("SIGTERM");
  svc?.close();
  chain?.stop();
});

/** A wallet announced over EIP-6963 as QIE Wallet, relaying every request to anvil's unlocked accounts. */
const WALLET = (account: string) => `(() => {
  localStorage.setItem("tyrell.wallet.rdns", "me.qiewallet");
  sessionStorage.setItem("mock-connected", "1");
  let chainId = "0x7a69";
  const listeners = {};
  const emit = (e, v) => (listeners[e] || []).forEach((f) => f(v));
  const provider = {
    async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return ["${account}"];
      if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
      if (method === "eth_chainId") return chainId;
      if (method === "net_version") return String(parseInt(chainId, 16));
      if (method === "wallet_switchEthereumChain") { if (params[0].chainId !== "0x7a69") { const e = new Error("Unrecognized chain"); e.code = 4902; throw e; } return null; }
      return window.__rpc(method, params || []);
    },
    on(e, f) { (listeners[e] = listeners[e] || []).push(f); },
    removeListener(e, f) { listeners[e] = (listeners[e] || []).filter((x) => x !== f); },
  };
  const info = { uuid: "test-qie", name: "QIE Wallet", icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiPjxyZWN0IHdpZHRoPSIxIiBoZWlnaHQ9IjEiIGZpbGw9IiM3YzVjZmYiLz48L3N2Zz4=", rdns: "me.qiewallet" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;

async function signedInPage(account: Address, width = 1280): Promise<{ page: Page; ctx: BrowserContext; close: () => Promise<void> }> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  await ctx.addCookies([{ name: SESSION_COOKIE, value: cookieFor(account), url }]);
  const page = await ctx.newPage();
  await page.exposeFunction("__rpc", async (method: string, params: unknown[]) => {
    const r = await fetch(chain.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = (await r.json()) as { result?: unknown; error?: { message: string; code: number } };
    if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
    return j.result;
  });
  await page.addInitScript(WALLET(account));
  return { page, ctx, close: () => browser.close() };
}

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};

/** A call to our own API with a session cookie (or none). */
const api = (path: string, init: RequestInit & { as?: Address } = {}) => {
  const { as, ...rest } = init;
  return fetch(`${url}${path}`, { ...rest, headers: { ...(rest.headers as Record<string, string>), ...(as ? { cookie: `${SESSION_COOKIE}=${encodeURIComponent(cookieFor(as))}` } : {}) } });
};

describe("a hosted Tyrell account, created and used from the console", () => {
  it("signed out, the service routes refuse; cross-site writes are refused too", async () => {
    expect((await api("/api/service/me")).status).toBe(401);
    expect((await api("/api/service/accounts/acc_1/say", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    const cross = await api("/api/service/accounts", { as: owner, method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ chainId: 31337 }) });
    expect(cross.status).toBe(403);
    expect((await api("/api/service/nope", { as: owner })).status).toBe(404);
    // the browser cannot name the owner: the header comes from the session
    const me = await api("/api/service/me", { as: owner, headers: { "x-tyrell-owner": other } });
    expect(me.status).toBe(200);
    expect(svc.calls.at(-1)!.owner).toBe(owner);
  });

  it("a wallet with no account creates one: keys, four contracts, lane keys, cap, gas, start", async () => {
    const { page, close } = await signedInPage(owner);
    try {
      await page.goto(`${url}/console`);
      await page.getByText("Create your Tyrell account").waitFor({ timeout: 30_000 });
      await shot(page, "wizard-choose-1280");
      await page.getByRole("button", { name: /Use Tyrell in the app/ }).click();
      await shot(page, "wizard-steps-1280");
      const step = async (button: string, nextButton: string) => {
        await page.getByRole("button", { name: button }).click();
        await page.getByRole("button", { name: nextButton }).waitFor({ timeout: 90_000 });
      };
      await step("Create the keys", "Deploy the contracts");
      await step("Deploy the contracts", "Register the keys");
      await shot(page, "wizard-deployed-1280");
      await step("Register the keys", "Set the cap");
      await page.getByLabel("Daily cap").fill("7");
      await step("Set the cap", "Send the QIE");
      await shot(page, "wizard-topup-1280");
      await page.getByLabel("QIE for each address").fill("0.02");
      await step("Send the QIE", "Start my account");
      await page.getByRole("button", { name: "Start my account" }).click();
      await page.getByText("Verified memories").first().waitFor({ timeout: 60_000 });
      await shot(page, "console-hosted-1280");

      const acc = svc.accounts.find((a) => a.owner === owner && a.mode === "hosted")!;
      expect(acc.status).toBe("active");
      const d = acc.deployment as Record<string, Address>;
      // the contracts are real, owned by the wallet, with the service's keys and gas funded
      expect(await chain.pub.getBalance({ address: acc.addresses.submitter })).toBe(parseEther("0.02"));
      expect(await chain.pub.getBalance({ address: acc.addresses.signer })).toBe(parseEther("0.02"));
      const cap = await chain.pub.readContract({
        address: d.guardedVault!,
        abi: [{ type: "function", name: "globalDailyCap", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const,
        functionName: "globalDailyCap",
        args: [d.token!],
      });
      expect(cap).toBe(7_000_000n);
      expect(svc.calls.filter((c) => c.path === "/v1/accounts" && c.method === "POST").every((c) => c.owner === owner)).toBe(true);
    } finally {
      await close();
    }
  }, 240_000);

  it("from the console the owner tops up gas, asks the agent, tells Tyrell, manages payees, quarantines and releases", async () => {
    const acc = svc.accounts.find((a) => a.owner === owner && a.mode === "hosted" && a.status === "active")!;
    const calls = (suffix: string, method = "POST") => svc.calls.filter((c) => c.method === method && c.path === `/v1/accounts/${acc.id}/${suffix}`);
    const { page, close } = await signedInPage(owner);
    try {
      await page.goto(`${url}/console?tab=account`);
      await page.getByRole("heading", { name: "Gas for your account" }).first().waitFor({ timeout: 30_000 });
      await page.getByText("0.0200 QIE").first().waitFor();
      await page.getByLabel("QIE to each gas address").fill("0.01");
      await page.getByRole("button", { name: "Top up from my wallet" }).click();
      await page.getByText("Sent 0.01 QIE to each.").waitFor({ timeout: 60_000 });
      expect(await chain.pub.getBalance({ address: acc.addresses.signer })).toBe(parseEther("0.03"));
      await shot(page, "action-gas-1280");

      await page.goto(`${url}/console?tab=decisions`);
      await page.getByLabel("Message for your agent").fill("Pay this month's rent");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page.getByText("I proposed this month's rent to the landlord.").waitFor({ timeout: 30_000 });
      expect(calls("steward").at(-1)).toMatchObject({ owner, body: { message: "Pay this month's rent" } });
      await page.getByLabel("Instruction").fill("Pay rent to landlord, 5 QUSDC, on the 1st");
      await page.getByRole("button", { name: "Record it" }).click();
      await page.getByText(/^Recorded\./).waitFor();
      expect(calls("say").at(-1)).toMatchObject({ owner, body: { text: "Pay rent to landlord, 5 QUSDC, on the 1st" } });
      await shot(page, "action-agent-1280");
      await page.getByRole("button", { name: "Open decision →" }).first().click();
      await page.getByRole("button", { name: "← All decisions" }).waitFor();

      await page.goto(`${url}/console`);
      await page.getByRole("button", { name: "Add a payee" }).click();
      await page.getByLabel("Payee label").fill("plumber");
      await page.getByLabel("Payee QIE ID or address").fill(other);
      await page.getByRole("button", { name: "Add payee" }).click();
      await page.getByText('Payee "plumber" added on-chain.').waitFor();
      expect(calls("payees").at(-1)).toMatchObject({ owner, body: { label: "plumber", address: other, capPerTx: "5", capPerDay: "5" } });

      // by QIE ID (the spec's way): an unknown name is refused; a known one is checked, shown, then added
      await page.getByRole("button", { name: "Add a payee" }).click();
      await page.getByLabel("Payee QIE ID or address").fill("nobody.qie");
      await page.getByRole("button", { name: "Check this QIE ID" }).click();
      await page.getByText("nobody.qie does not resolve to an address").waitFor();
      expect(await page.getByRole("button", { name: "Add payee" }).isDisabled()).toBe(true);
      await page.getByLabel("Payee QIE ID or address").fill("landlord");
      await page.getByRole("button", { name: "Check this QIE ID" }).click();
      await page.getByText("Checked both ways").waitFor();
      await page.getByRole("button", { name: "Add payee" }).click();
      await page.getByText('Payee "landlord" (landlord.qie) added on-chain.').waitFor();
      expect(calls("payees").at(-1)).toMatchObject({ owner, body: { label: "landlord", qieId: "landlord.qie", capPerTx: "5", capPerDay: "5" } });
      expect(calls("payees").at(-1)!.body).not.toHaveProperty("address");
      await shot(page, "action-payee-1280");
      await page.getByRole("button", { name: "Open payee school" }).click();
      await page.getByRole("button", { name: "Remove this payee" }).click();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await page.getByText("Removed on-chain.").waitFor();
      expect(svc.calls.filter((c) => c.path === `/v1/accounts/${acc.id}/removepayee/school`)).toEqual([expect.objectContaining({ method: "POST", owner })]);

      await page.goto(`${url}/console?incident=0x01a21ba15d1c76b38619637b98d1c339`);
      await page.getByRole("button", { name: "Preview the quarantine" }).click();
      await page.getByText("3 memories, 1 decisions, 1 vault payments would be excluded.").waitFor();
      await page.getByLabel("Quarantine reason").fill("dust from a lookalike address");
      await page.getByRole("button", { name: "Quarantine", exact: true }).click();
      await page.getByText("Quarantined on-chain.").waitFor();
      expect(calls("quarantine").map((c) => c.body)).toEqual([
        { type: "source", value: "0xdf59111111111111111111111111111111115e5c", preview: true, reason: "preview" },
        { type: "source", value: "0xdf59111111111111111111111111111111115e5c", reason: "dust from a lookalike address" },
      ]);
      await shot(page, "action-quarantine-1280");

      await page.goto(`${url}/console?seed=1`);
      await page.getByRole("button", { name: "Release this quarantine" }).click();
      await page.getByLabel("Release reason").fill("false alarm");
      await page.getByRole("button", { name: "Release", exact: true }).click();
      await page.getByText("Released. These memories count again.").waitFor();
      expect(calls("release").at(-1)).toMatchObject({ owner, body: { seedId: 1, reason: "false alarm" } });
    } finally {
      await close();
    }
  }, 240_000);

  it("service errors reach the user in plain words: the agent's AI not configured, why activation failed", async () => {
    const acc = svc.accounts.find((a) => a.owner === owner && a.status === "active")!;
    const json = { "content-type": "application/json" };
    const ai = await api(`/api/service/accounts/${acc.id}/steward`, { as: owner, method: "POST", headers: json, body: JSON.stringify({ message: "no ai" }) });
    expect(ai.status).toBe(503);
    expect(await ai.json()).toMatchObject({ error: "The agent's AI isn't configured on the Tyrell service yet." });
    // a draft activated against contracts that do not match it: 422 with one line per problem
    const draft = (await (await api("/api/service/accounts", { as: owner, method: "POST", headers: json, body: JSON.stringify({ chainId: 31337 }) })).json()) as { id: string };
    const bad = await api(`/api/service/accounts/${draft.id}/activate`, { as: owner, method: "POST", headers: json, body: JSON.stringify({ deployment: acc.deployment }) });
    expect(bad.status).toBe(422);
    const j = (await bad.json()) as { error: string; detail: string[] };
    expect(j.detail).toContain("the user lane key is not registered");
    // and an unfinished draft can be thrown away
    expect((await api(`/api/service/accounts/${draft.id}/delete`, { as: owner, method: "POST", headers: json, body: "{}" })).status).toBe(200);
    expect(svc.accounts.some((a) => a.id === draft.id)).toBe(false);
    // payee removal is a POST, never an HTTP DELETE
    expect((await api(`/api/service/accounts/${acc.id}/payees/school`, { as: owner, method: "POST", headers: json, body: "{}" })).status).toBe(404);
  });

  it("an account archived while the console is open: the console moves on to creating an account", async () => {
    const acc = svc.accounts.find((a) => a.owner === owner && a.status === "active")!;
    const { page, close } = await signedInPage(owner);
    try {
      await page.goto(`${url}/console`);
      await page.getByText("Verified memories").first().waitFor({ timeout: 30_000 });
      acc.status = "archived";
      await page.getByText("Create your Tyrell account").waitFor({ timeout: 45_000 });
      expect(await page.getByText("Connect your Tyrell").count()).toBe(0);
    } finally {
      acc.status = "active";
      await close();
    }
  }, 120_000);

  it("another wallet cannot see or act on the account, and the recorded run never appears in its console", async () => {
    const acc = svc.accounts.find((a) => a.owner === owner && a.status === "active")!;
    expect((await api(`/api/view?account=${acc.id}`, { as: other })).status).toBe(404);
    expect((await api(`/api/service/accounts/${acc.id}/balance`, { as: other })).status).toBe(404);
    const say = await api(`/api/service/accounts/${acc.id}/say`, { as: other, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "pay me" }) });
    expect(say.status).toBe(404);
    expect((await api(`/api/view`, { as: owner })).status).toBe(200);
    const { page, close } = await signedInPage(other);
    try {
      await page.goto(`${url}/console`);
      await page.getByText("Create your Tyrell account").waitFor({ timeout: 30_000 });
      expect(await page.getByText("Verified memories").count()).toBe(0);
    } finally {
      await close();
    }
  }, 120_000);

  it("the self-hosted path links a control's view API, and the console still serves only the on-chain owner", async () => {
    const { page, close } = await signedInPage(other, 375);
    try {
      await page.goto(`${url}/console`);
      await page.getByRole("button", { name: /Use the CLI on my computer/ }).click();
      await page.getByText("Run Tyrell on your computer").waitFor();
      await shot(page, "wizard-cli-375");
      await page.getByLabel("View API URL").fill("https://my-tunnel.example");
      await page.getByLabel("View API token").fill(LINK_TOKEN);
      await page.getByRole("button", { name: "Link my Tyrell" }).click();
      // the linked deployment (the recording's contracts) is not owned by this wallet: the console says so
      await page.getByText("This wallet does not own the deployment").waitFor({ timeout: 30_000 });
      expect(svc.calls.find((c) => c.path === "/v1/accounts/link")).toMatchObject({ owner: other, body: { url: "https://my-tunnel.example", token: LINK_TOKEN } });
    } finally {
      await close();
    }
  }, 120_000);

  it("on a phone, the wizard and the console actions fit the screen", async () => {
    const { page, close } = await signedInPage(owner, 375);
    try {
      await page.goto(`${url}/console?tab=decisions`);
      await page.getByText("Ask your agent").waitFor({ timeout: 30_000 });
      await shot(page, "action-agent-375");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await page.goto(`${url}/console?tab=account`);
      await page.getByRole("heading", { name: "Gas for your account" }).first().waitFor();
      await shot(page, "action-gas-375");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    } finally {
      await close();
    }
  }, 120_000);
});
