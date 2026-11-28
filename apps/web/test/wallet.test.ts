import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { getAddress, zeroAddress, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { laneRegistryAbi } from "@tyrell/chain";
import { startChainlab, type Chainlab } from "../../../test/support/anvil";
import { ensureBuild, webEnv } from "./nextBuild";

/*
 * Wallet login and owner actions in a real browser, in both wallet modes:
 *  - "reown": Reown AppKit, the site's wallet connection (browser wallets need no relay, so no project id);
 *  - "injected": NEXT_PUBLIC_WALLET_MODE=injected, the plain browser-wallet picker.
 * A fresh anvil chain gets the same contract addresses as the local-chain recording in
 * test/fixtures/snapshot-local.json, which the console reads through its live mode (TYRELL_API_URL, a
 * stand-in for control's view API), and a test wallet announced over EIP-6963 as QIE Wallet forwards
 * every request to anvil's unlocked owner account. The console is behind Sign-In with Ethereum and checks
 * LaneRegistry.owner() through TYRELL_OWNER_RPC_URL, here a relay to whichever anvil chain the current mode
 * runs. (The site's own recording, public/snapshot.json, comes from QIE testnet and lives on the playground.)
 */

const WEB = join(__dirname, "..");
const NEXT = join(WEB, "node_modules/.bin/next");
const SNAPSHOT = join(WEB, "test/fixtures/snapshot-local.json");
const MODES = {
  injected: { distDir: ".next-injected", env: { NEXT_PUBLIC_WALLET_MODE: "injected" } as Record<string, string> },
  reown: { distDir: ".next", env: { NEXT_PUBLIC_WALLET_MODE: "reown" } as Record<string, string> },
} as const;
type Mode = keyof typeof MODES;

const servers: ChildProcess[] = [];
const urls: Partial<Record<Mode, string>> = {};
let viewApi: Server | undefined;
let viewUrl = "";
let rpcRelay: Server | undefined;
let rpcUrl = "";
/** Where the relay forwards: the current mode's anvil. */
let chainUrl = "";

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

async function serve(mode: Mode): Promise<string> {
  const { distDir, env: extra } = MODES[mode];
  const env = webEnv(distDir, extra);
  await ensureBuild(distDir, env);
  const port = await freePort();
  servers.push(spawn(NEXT, ["start", "-p", String(port), "-H", "127.0.0.1"], { cwd: WEB, env: { ...env, TYRELL_API_URL: viewUrl, TYRELL_OWNER_RPC_URL: rpcUrl }, stdio: "ignore" }));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${url}/api/auth/session`)).status) break;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return url;
}

beforeAll(async () => {
  // control's read-only view API, played by a local server that returns the local-chain recording
  const doc = readFileSync(SNAPSHOT, "utf8");
  viewApi = createHttpServer((req, res) => (req.url === "/api/view" ? res.writeHead(200, { "content-type": "application/json" }).end(doc) : res.writeHead(404).end()));
  await new Promise<void>((r) => viewApi!.listen(0, "127.0.0.1", () => r()));
  viewUrl = `http://127.0.0.1:${(viewApi.address() as { port: number }).port}`;
  // the owner check's chain RPC: relays to the anvil chain of the mode under test
  rpcRelay = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      void fetch(chainUrl, { method: "POST", headers: { "content-type": "application/json" }, body })
        .then(async (r) => res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text()))
        .catch(() => res.writeHead(502).end());
    });
  });
  await new Promise<void>((r) => rpcRelay!.listen(0, "127.0.0.1", () => r()));
  rpcUrl = `http://127.0.0.1:${(rpcRelay.address() as { port: number }).port}`;
  urls.injected = await serve("injected");
  urls.reown = await serve("reown");
}, 600_000);

afterAll(() => {
  servers.forEach((s) => s.kill("SIGTERM"));
  viewApi?.close();
  rpcRelay?.close();
});

/** Injected before any page script: an EIP-1193 wallet that relays to anvil through the test process. */
const WALLET = `(() => {
  let chainId = "0x7a69";
  const listeners = {};
  const emit = (e, v) => (listeners[e] || []).forEach((f) => f(v));
  const ok = () => sessionStorage.getItem("mock-connected");
  const accounts = () => window.__rpc("eth_accounts", []).then((a) => a.slice(0, 1));
  const provider = {
    async request({ method, params }) {
      if (method === "eth_requestAccounts") { sessionStorage.setItem("mock-connected", "1"); const a = await accounts(); emit("accountsChanged", a); return a; }
      if (method === "eth_accounts") return ok() ? accounts() : [];
      if (method === "wallet_requestPermissions") { sessionStorage.setItem("mock-connected", "1"); return [{ parentCapability: "eth_accounts" }]; }
      if (method === "wallet_getPermissions") return ok() ? [{ parentCapability: "eth_accounts" }] : [];
      if (method === "wallet_revokePermissions") { sessionStorage.removeItem("mock-connected"); return null; }
      if (method === "eth_chainId") return chainId;
      if (method === "net_version") return String(parseInt(chainId, 16));
      if (method === "wallet_switchEthereumChain") {
        const want = params[0].chainId;
        if (want !== "0x7a69" && want !== "0x7c6") { const e = new Error("Unrecognized chain"); e.code = 4902; throw e; }
        chainId = want; emit("chainChanged", want); return null;
      }
      if (method === "wallet_addEthereumChain") return null;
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

async function walletPage(lab: Chainlab): Promise<{ page: Page; close: () => Promise<void> }> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.exposeFunction("__rpc", async (method: string, params: unknown[]) => {
    const r = await fetch(lab.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = (await r.json()) as { result?: unknown; error?: { message: string; code: number } };
    if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
    return j.result;
  });
  await page.addInitScript(WALLET);
  return { page, close: () => browser.close() };
}

describe.each(Object.keys(MODES) as Mode[])("wallet login and owner actions (%s)", (mode) => {
  let lab: Chainlab;
  beforeAll(async () => {
    lab = await startChainlab();
    chainUrl = lab.url;
  }, 120_000);
  afterAll(() => lab?.stop());

  it("before signing in, the console shows only the sign-in gate", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${urls[mode]!}/console`);
      await page.getByText("Sign in to open your console").waitFor();
      await page.getByRole("button", { name: "Connect wallet" }).last().waitFor();
      expect(await page.getByText("Verified memories").count()).toBe(0);
      expect((await fetch(`${urls[mode]!}/api/view`)).status).toBe(401);
    } finally {
      await browser.close();
    }
  });

  it("connects QIE Wallet, signs in, reads the owner role and revokes a lane key on-chain", async () => {
    const snap = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { contracts: { memoryAnchor: string } };
    expect(snap.contracts.memoryAnchor.toLowerCase(), "snapshot contracts must match a fresh chainlab deployment").toBe(lab.deployment.memoryAnchor.toLowerCase());
    const url = urls[mode]!;
    const owner = getAddress(lab.owner);
    const { page, close } = await walletPage(lab);
    try {
      // the get-started checklist reacts to the wallet
      await page.goto(`${url}/start`, { waitUntil: "networkidle" });
      await page.getByText("QIE Wallet is installed in this browser.").waitFor();
      await page.locator("main").getByRole("button", { name: "Connect wallet" }).first().click();

      const sheet = page.getByRole("dialog", { name: "Wallet" });
      if (mode === "reown") {
        // Reown AppKit's modal: QIE Wallet is listed once, as installed
        const modal = page.locator("w3m-modal");
        await modal.getByText("WalletConnect").first().waitFor({ timeout: 20_000 });
        expect(await modal.getByText("QIE Wallet", { exact: true }).count()).toBe(1);
        await modal.getByText("QIE Wallet", { exact: true }).click();
        await page.locator("header").getByRole("button", { name: `Wallet ${owner.slice(0, 6)}…${owner.slice(-4)}` }).or(page.locator("header button", { hasText: `${owner.slice(0, 6)}…` })).first().waitFor({ timeout: 20_000 });
        await page.locator("w3m-modal.open").waitFor({ state: "detached", timeout: 10_000 }).catch(() => page.keyboard.press("Escape"));
        await page.locator("header button", { hasText: `${owner.slice(0, 6)}…` }).first().click();
      } else {
        await sheet.getByRole("button", { name: /QIE Wallet/ }).click();
      }
      await sheet.getByText("Not signed in").waitFor();
      if (mode === "reown") await sheet.getByText("Connected with Reown · WalletConnect").waitFor();
      await sheet.getByRole("button", { name: "Sign in with your wallet" }).click();
      await sheet.getByText("Signed in", { exact: true }).waitFor({ timeout: 15_000 });
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem("tyrell.wallet.session") ?? "{}").address)).toBe(owner);
      // the server checked the signature and set the session cookie
      expect(await page.evaluate(() => fetch("/api/auth/session").then((r) => r.json()))).toMatchObject({ address: owner });
      await page.keyboard.press("Escape");
      await page.getByText(`Signed in as ${owner}.`).waitFor();
      expect(await page.locator("pre", { hasText: "--owner" }).innerText()).toContain(`--owner ${owner}`);

      // the console, signed in as the deployment's owner: the live view, then the Account tab with the owner
      // role, the four lane keys, and a revoke
      await page.goto(`${url}/console`, { waitUntil: "networkidle" });
      await page.getByText("Verified memories").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Account", exact: true }).click();
      await page.getByText("Role here:").waitFor({ timeout: 20_000 });
      // a local test chain is never offered to the wallet; this wallet is already on it
      expect(await page.getByRole("button", { name: /Switch wallet to Local chain/ }).count()).toBe(0);
      await page.getByText("Role here:").locator("..").getByText("Owner", { exact: true }).waitFor({ timeout: 20_000 });
      const agent = lab.lanes.agent.address as Address;
      await page.getByText(`${agent.slice(0, 6)}…${agent.slice(-4)}`).waitFor();
      const agentRow = page.locator("li", { hasText: "agent" }).filter({ hasText: "Steward" });
      await agentRow.getByRole("button", { name: "Revoke" }).click();
      await agentRow.getByRole("textbox").fill(`e2e (${mode}): suspected compromise`);
      await agentRow.getByRole("button", { name: "Revoke the agent key" }).click();
      await agentRow.getByText("no active key").waitFor({ timeout: 20_000 });

      expect(await lab.pub.readContract({ address: lab.deployment.laneRegistry, abi: laneRegistryAbi, functionName: "activeKey", args: [2] })).toBe(zeroAddress);
      expect(await lab.pub.readContract({ address: lab.deployment.laneRegistry, abi: laneRegistryAbi, functionName: "activeKey", args: [1] })).toBe(lab.lanes.user.address);

      // then add a new agent key, created in the browser and downloaded encrypted
      await agentRow.getByRole("button", { name: "Add key" }).click();
      await agentRow.getByLabel("Password to encrypt the key file").fill("correct horse battery");
      await agentRow.getByLabel("Same password again").fill("correct horse battery");
      const dl = page.waitForEvent("download");
      await agentRow.getByRole("button", { name: "Create and download agent.json" }).click();
      const ks = JSON.parse(readFileSync(await (await dl).path(), "utf8")) as { address: string; tyrell: { role: string } };
      expect(ks.tyrell.role).toBe("agent");
      // the transaction waits until the owner confirms the file is saved
      const add = agentRow.getByRole("button", { name: "Add the agent key" });
      expect(await add.isDisabled()).toBe(true);
      await agentRow.getByLabel("I saved agent.json").check();
      await add.click();
      await agentRow.getByText("no active key").waitFor({ state: "detached", timeout: 20_000 });
      expect(await lab.pub.readContract({ address: lab.deployment.laneRegistry, abi: laneRegistryAbi, functionName: "activeKey", args: [2] })).toBe(getAddress(`0x${ks.address}`));
    } finally {
      await close();
    }
  }, 180_000);
});
