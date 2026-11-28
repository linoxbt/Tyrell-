import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext } from "playwright";
import { ensureBuild, webEnv } from "./nextBuild";
import { siweSignIn } from "./siwe";

/*
 * T-19 and the console's access rules.
 *  - The recorded run (public/snapshot.json, from QIE mainnet) is on the playground (/playground/recorded): its
 *    blast radius matches `tyrell blast`, and every item opens its own page.
 *  - The console (/console) is behind Sign-In with Ethereum and serves control's live view only to the
 *    deployment's owner. Server A has no live deployment; server B points at a stand-in control (serving the
 *    local-chain fixture) and a stand-in chain RPC whose LaneRegistry.owner() is OWNER.
 */

const WEB = join(__dirname, "..");
const SNAPSHOT = join(WEB, "public/snapshot.json");
const LOCAL = join(WEB, "test/fixtures/snapshot-local.json");
const EXPECTED = `${SNAPSHOT}.blast.json`;
const ready = existsSync(SNAPSHOT) && existsSync(EXPECTED);
const NEXT = join(WEB, "node_modules/.bin/next");

const OWNER = privateKeyToAccount(keccak256(toBytes("t19 owner")));
const OTHER = privateKeyToAccount(keccak256(toBytes("t19 someone else")));

const servers: ChildProcess[] = [];
const stubs: Server[] = [];
let url = ""; // server A
let liveUrl = ""; // server B

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));

async function start(env: NodeJS.ProcessEnv): Promise<string> {
  const port = await freePort();
  const u = `http://127.0.0.1:${port}`;
  servers.push(spawn(NEXT, ["start", "-p", String(port), "-H", "127.0.0.1"], { cwd: WEB, env, stdio: "ignore" }));
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${u}/api/auth/session`)).status) break;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return u;
}

beforeAll(async () => {
  if (!ready) return;
  const env = webEnv(".next");
  await ensureBuild(".next", env);
  // control's view API, played by a server returning the local-chain fixture
  const doc = readFileSync(LOCAL, "utf8");
  const control = createHttpServer((req, res) => (req.url === "/api/view" ? res.writeHead(200, { "content-type": "application/json" }).end(doc) : res.writeHead(404).end()));
  // the chain: LaneRegistry.owner() is OWNER
  const rpc = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const reply = (m: { id: number; method: string }) => ({
        jsonrpc: "2.0",
        id: m.id,
        ...(m.method === "eth_call" ? { result: encodeAbiParameters([{ type: "address" }], [OWNER.address]) } : m.method === "eth_chainId" ? { result: "0x7a69" } : { error: { code: -32601, message: "no" } }),
      });
      const j = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(j) ? j.map(reply) : reply(j)));
    });
  });
  stubs.push(control, rpc);
  const [controlUrl, rpcUrl] = await Promise.all([listen(control), listen(rpc)]);
  [url, liveUrl] = await Promise.all([start(env), start({ ...env, TYRELL_API_URL: controlUrl, TYRELL_OWNER_RPC_URL: rpcUrl })]);
}, 300_000);

afterAll(() => {
  servers.forEach((s) => s.kill("SIGTERM"));
  stubs.forEach((s) => s.close());
});

async function browse<T>(fn: (b: Browser) => Promise<T>): Promise<T> {
  const { chromium } = await import("playwright");
  const b = await chromium.launch();
  try {
    return await fn(b);
  } finally {
    await b.close();
  }
}

/** A browser context already signed in (the session cookie from a Node sign-in). */
async function signedIn(b: Browser, base: string, cookie: string, viewport = { width: 1280, height: 900 }): Promise<BrowserContext> {
  const ctx = await b.newContext({ viewport });
  const [name, value] = cookie.split("=") as [string, string];
  await ctx.addCookies([{ name, value, url: base }]);
  return ctx;
}

describe.skipIf(!ready)("the console is behind sign-in, and serves only the deployment's owner", () => {
  it("the recording is a static file; the console's data needs a signed-in owner", async () => {
    const s = await fetch(`${url}/snapshot.json`);
    expect(s.ok).toBe(true);
    expect(((await s.json()) as { v: number; chainId: number }).chainId).toBe(1990);
    expect((await fetch(`${url}/api/view`)).status).toBe(401);
    expect((await fetch(`${url}/api/auth/session`)).status).toBe(401);
  });

  it("Sign-In with Ethereum: a good signature gets a session; wrong site, forged signature, cross-site, no nonce and wrong chain do not", async () => {
    const ok = await siweSignIn(url, OWNER);
    expect(ok.res.status).toBe(200);
    expect(ok.cookie).toMatch(/^tyrell_session=/);
    const me = await fetch(`${url}/api/auth/session`, { headers: { cookie: ok.cookie } });
    expect(((await me.json()) as { address: string }).address).toBe(OWNER.address);
    // no live deployment on server A
    const v = await fetch(`${url}/api/view`, { headers: { cookie: ok.cookie } });
    expect(v.status).toBe(404);
    expect(((await v.json()) as { error: string }).error).toBe("no-deployment");

    expect((await siweSignIn(url, OWNER, { domain: "evil.example" })).res.status).toBe(401);
    expect((await siweSignIn(url, OWNER, { signWith: OTHER })).res.status).toBe(401);
    expect((await siweSignIn(url, OWNER, { nonce: "f".repeat(32) })).res.status).toBe(401);
    expect((await siweSignIn(url, OWNER, { origin: "https://evil.example" })).res.status).toBe(403);
    expect((await siweSignIn(url, OWNER, { chainId: 1 })).res.status).toBe(400);
    const noCookie = await fetch(`${url}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ message: "x", signature: "0x00" }) });
    expect(noCookie.status).toBe(401);
    // a session cookie for another secret, or a tampered one, is nobody
    expect((await fetch(`${url}/api/view`, { headers: { cookie: `${ok.cookie}x` } })).status).toBe(401);

    const out = await fetch(`${url}/api/auth/logout`, { method: "POST", headers: { "content-type": "application/json", origin: url, cookie: ok.cookie }, body: "{}" });
    expect(out.headers.getSetCookie().join()).toMatch(/tyrell_session=;.*Max-Age=0/);
  });

  it("with a live deployment, only its owner (LaneRegistry.owner on-chain) gets the view", async () => {
    const owner = await siweSignIn(liveUrl, OWNER, { chainId: 31337 }); // the live deployment's own chain is accepted
    expect(owner.res.status).toBe(200);
    const v = await fetch(`${liveUrl}/api/view`, { headers: { cookie: owner.cookie } });
    expect(v.status).toBe(200);
    expect(v.headers.get("x-tyrell-source")).toBe("live");
    expect(((await v.json()) as { chainId: number }).chainId).toBe(31337);

    const other = await siweSignIn(liveUrl, OTHER, { chainId: 1983 });
    const no = await fetch(`${liveUrl}/api/view`, { headers: { cookie: other.cookie } });
    expect(no.status).toBe(403);
    expect(((await no.json()) as { error: string }).error).toBe("not-owner");
  });

  it("signed out, the console shows the sign-in gate and none of the data", async () => {
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${liveUrl}/console`);
      await page.getByText("Sign in to open your console").waitFor();
      await page.getByRole("link", { name: "Explore a recorded run in the playground →" }).waitFor();
      expect(await page.getByText("Verified memories").count()).toBe(0);
      expect(await page.getByText(/Recorded/).count()).toBe(0);
      if (process.env.WEB_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.WEB_SCREENSHOT_DIR, "console-gate.png") });
    });
  });

  it("signed in: the owner sees the live console (and can sign out); anyone else, or no deployment, is told why", async () => {
    const owner = await siweSignIn(liveUrl, OWNER, { chainId: 31337 });
    const other = await siweSignIn(liveUrl, OTHER, { chainId: 1983 });
    const lone = await siweSignIn(url, OWNER);
    await browse(async (b) => {
      const page = await (await signedIn(b, liveUrl, owner.cookie)).newPage();
      await page.goto(`${liveUrl}/console`);
      await page.getByText("Verified memories").waitFor({ timeout: 20_000 });
      await page.getByText(`signed in ${OWNER.address.slice(0, 6)}…${OWNER.address.slice(-4)}`).waitFor();
      expect(await page.getByText(/Recorded/).count()).toBe(0);
      if (process.env.WEB_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.WEB_SCREENSHOT_DIR, "console-signed-in.png") });
      // a local-chain deployment: the Account tab explains itself and never offers that chain to the wallet
      await page.getByRole("button", { name: "Account", exact: true }).click();
      await page.getByText(/local test chain/).waitFor();
      expect(await page.getByText(/Switch wallet to/).count()).toBe(0);
      // the items open their pages here too
      await page.getByRole("button", { name: "Decisions", exact: true }).click();
      await page.getByRole("button", { name: "See details →" }).first().click();
      await page.getByText("Policy trace", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByText("Sign in to open your console").waitFor({ timeout: 15_000 });

      const p2 = await (await signedIn(b, liveUrl, other.cookie)).newPage();
      await p2.goto(`${liveUrl}/console`);
      await p2.getByText("This wallet does not own the deployment").waitFor({ timeout: 20_000 });
      expect(await p2.getByText("Verified memories").count()).toBe(0);

      const p3 = await (await signedIn(b, url, lone.cookie)).newPage();
      await p3.goto(`${url}/console`);
      await p3.getByText("No deployment is connected to this console").waitFor({ timeout: 20_000 });
    });
  }, 120_000);
});

describe.skipIf(!ready)("T-19: the recorded run on the playground; its blast radius matches `tyrell blast`", () => {
  it("draws the same memories, decisions and parent -> child edges for the demo seed", async () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { seedId: number; memories: string[]; decisions: string[]; memoryEdges: number };
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 });
      await page.goto(`${url}/playground/recorded`);
      await page.getByText("Recorded run on QIE mainnet").waitFor();
      await page.getByRole("button", { name: "Blast radius", exact: true }).click();
      await page.locator("select").selectOption(String(expected.seedId));
      const g = page.getByTestId("lineage-graph");
      await g.waitFor();
      await page.waitForTimeout(500);
      const drawn = (await g.getAttribute("data-memories"))!.split(",").filter(Boolean);
      expect([...drawn].sort()).toEqual([...expected.memories].sort());
      const nodeIds = await page.locator(".react-flow__node-memory").evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
      expect([...nodeIds].sort()).toEqual([...expected.memories].sort());
      const memoryEdges = await page.locator(".react-flow__edge").evaluateAll((els) => els.map((e) => e.getAttribute("data-id") ?? e.getAttribute("aria-label") ?? ""));
      expect(memoryEdges.length).toBeGreaterThanOrEqual(expected.memoryEdges);
      // a node opens its panel, and the panel its page
      await page.locator(".react-flow__node-memory").first().click();
      await page.getByRole("button", { name: "Open details →" }).click();
      await page.getByText("What it says", { exact: true }).waitFor();
      if (process.env.WEB_SCREENSHOT_DIR) {
        await page.goBack();
        await page.screenshot({ path: join(process.env.WEB_SCREENSHOT_DIR, "blast.png") });
      }
    });
  });

  it("the link `tyrell blast` prints (?tab=blast&seed=N) opens that seed's blast radius", async () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { seedId: number; memories: string[] };
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 });
      await page.goto(`${url}/playground/recorded?tab=blast&seed=${expected.seedId}`);
      const g = page.getByTestId("lineage-graph");
      await g.waitFor();
      await page.waitForTimeout(500);
      expect(await page.locator("select").inputValue()).toBe(String(expected.seedId));
      const drawn = (await g.getAttribute("data-memories"))!.split(",").filter(Boolean);
      expect([...drawn].sort()).toEqual([...expected.memories].sort());
    });
  });

  it("the landing page's examples are the recorded run, and each opens its page in the playground", async () => {
    await browse(async (b) => {
      // phone: the compact dashboard's decision card and stat cards
      const phone = await b.newPage({ viewport: { width: 390, height: 844 } });
      await phone.goto(`${url}/`);
      await phone.locator("a:visible", { hasText: "Open details →" }).first().click();
      await phone.waitForURL(/\/playground\/recorded\?decision=0x[0-9a-f]{32}$/);
      await phone.getByText("What the model had read", { exact: false }).first().waitFor();
      // desktop: a stat card, an incident from the problem section, and a memory from the blast radius
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${url}/`);
      await page.locator("a:visible", { hasText: /^Payments blocked/ }).first().click();
      await page.waitForURL(/\/playground\/recorded\?tab=decisions&filter=blocked$/);
      await page.goto(`${url}/`);
      await page.locator('a[href^="/playground/recorded?incident=0x"]:visible').first().click();
      await page.getByText("Why the alarm went off").waitFor();
      await page.goto(`${url}/`);
      await page.locator('a[href^="/playground/recorded?memory=0x"]:visible').first().click();
      await page.waitForURL(/\?memory=0x[0-9a-f]{32}$/);
    });
  });

  it("an incident opens its own page, and the back button returns to the list", async () => {
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${url}/playground/recorded`);
      await page.getByRole("button", { name: /^Incidents/ }).click();
      await page.getByText("See details →").first().click();
      await page.getByText("Why the alarm went off").waitFor();
      expect(new URL(page.url()).searchParams.get("incident")).toMatch(/^0x[0-9a-f]{32}$/);
      for (const t of ["What arrived", "AI judge", "Quarantine", "Payments it touched", "The memory record"]) await page.getByText(t, { exact: true }).waitFor();
      await page.goBack();
      await page.getByText("See details →").first().waitFor();
      expect(new URL(page.url()).searchParams.get("incident")).toBeNull();
    });
  });

  it("an incident opened from a link goes back to the list, not off the site; lists work from the keyboard", async () => {
    const view = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { incidents: Array<{ memoryId: string }> };
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${url}/playground/recorded?incident=${view.incidents[0]!.memoryId}`);
      await page.getByText("Why the alarm went off").waitFor();
      await page.getByRole("button", { name: "← All incidents" }).click();
      await page.getByText("See details →").first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/playground/recorded");
      expect(new URL(page.url()).searchParams.get("incident")).toBeNull();

      await page.getByRole("button", { name: /^Open incident/ }).first().focus();
      await page.keyboard.press("Enter");
      await page.getByText("Why the alarm went off").waitFor();

      // a timeline row opens that memory's page from the keyboard
      await page.getByRole("button", { name: "Timeline", exact: true }).click();
      await page.getByRole("row", { name: /^Open memory/ }).first().focus();
      await page.keyboard.press("Enter");
      await page.getByText("What it says", { exact: true }).waitFor();
      expect(new URL(page.url()).searchParams.get("memory")).toMatch(/^0x[0-9a-f]{32}$/);
    });
  });

  it("every item opens its own page: stat cards, decisions, memories, payees and seeds (and fit a phone)", async () => {
    await browse(async (b) => {
      for (const viewport of [
        { width: 1280, height: 900 },
        { width: 375, height: 812 },
      ]) {
        const page = await b.newPage({ viewport });
        const shot = async (name: string) => {
          const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(over, `${name} overflows at ${viewport.width}px`).toBeLessThanOrEqual(0);
          if (process.env.WEB_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.WEB_SCREENSHOT_DIR, `${name}-${viewport.width}.png`), fullPage: true });
        };
        const rail = async (name: string) => {
          if (viewport.width < 768) await page.getByRole("button", { name: "Open menu" }).click();
          // a rail button's name can carry a count ("Incidents 12")
          await page.getByRole("button", { name: new RegExp(`^${name}( \\d+)?$`) }).locator("visible=true").first().click();
        };
        await page.goto(`${url}/playground/recorded`);
        await page.getByText("Verified memories").waitFor();
        await shot("recorded-overview");

        // stat card -> its list
        await page.getByRole("button", { name: /^Decisions: \d+\. Open the list/ }).click();
        expect(new URL(page.url()).searchParams.get("tab")).toBe("decisions");
        // a decision -> its page
        await page.getByRole("button", { name: "See details →" }).first().click();
        for (const t of ["The payment", "Policy trace", "What the agent said"]) await page.getByText(t, { exact: true }).waitFor();
        await page.getByText(/^What the model had read/).waitFor();
        expect(new URL(page.url()).searchParams.get("decision")).toMatch(/^0x[0-9a-f]{32}$/);
        await shot("decision");
        // a memory it read -> its page; back returns to the decision
        await page.getByText(/^What the model had read/).locator("..").getByRole("button").first().click();
        for (const t of ["What it says", "The memory record"]) await page.getByText(t, { exact: true }).waitFor();
        await page.getByText(/^Built from/).waitFor();
        await shot("memory");
        await page.goBack();
        await page.getByText("Policy trace", { exact: true }).waitFor();
        await page.getByRole("button", { name: "← All decisions" }).click();
        expect(new URL(page.url()).searchParams.get("tab")).toBe("decisions");

        // payments blocked -> the blocked ones
        await rail("Overview");
        await page.getByRole("button", { name: /^Payments blocked: \d+\. Open the list/ }).click();
        await page.getByText("Showing blocked payments.").waitFor();

        // a payee -> its page
        await rail("Overview");
        await page.getByRole("button", { name: /^Open payee / }).first().click();
        await page.getByText("The payee record", { exact: true }).waitFor();
        await page.getByText(/^Payments to /).waitFor();
        await shot("payee");
        await page.getByRole("button", { name: "← Overview" }).click();

        // a seed -> its page -> its blast radius
        await page.getByRole("button", { name: /^Open seed / }).first().click();
        await page.getByText("The seed", { exact: true }).waitFor();
        await page.getByText(/^Memories it covers/).waitFor();
        await shot("seed");
        await page.getByRole("button", { name: "See blast radius →" }).click();
        await page.getByTestId("lineage-graph").waitFor();

        // the policy trace card and a recent memory
        await rail("Overview");
        await page.getByRole("button", { name: /^Open decision / }).click();
        await page.getByText("The payment", { exact: true }).waitFor();
        await rail("Overview");
        await page.getByText("Recent memories").locator("..").getByRole("button").first().click();
        await page.getByText("What it says", { exact: true }).waitFor();

        // an incident page links to its memory's page
        await rail("Incidents");
        await page.getByText("See details →").first().click();
        await page.getByText("Why the alarm went off").waitFor();
        await shot("incident");
        await page.getByText("Recorded as memory").getByRole("button").click();
        await page.getByText("What it says", { exact: true }).waitFor();
        await page.close();
      }
    });
  }, 180_000);

  it("the Account tab on the QIE mainnet recording reads the lane keys through QIE's public RPC", async () => {
    // The browser's calls to QIE mainnet are answered here, from the keys the run left on-chain
    // (docs/MAINNET-RUN.md), so the test needs no network.
    const snap = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { chainId: number; contracts: { memoryAnchor: string; laneRegistry: string } };
    expect(snap.chainId).toBe(1990);
    const owner = "0xbD01CC9b08C44A1aB0959cFb39dF049C503A5234";
    const keys: Record<number, string> = {
      1: "0x89BB713B0aD5D7F9Da7A26E11E405F3E35A07491",
      2: "0x8f37BA4C2E11Fab2918573e123d04e2b0e1cAf1e",
      3: "0xE0fb2fF9CD032BC49c752b8D136ce8b89EA424BD",
      4: "0xeFA7186E2b1aE5f33cAf736bF9F632a5F2F5093d",
    };
    const { decodeFunctionData, encodeFunctionResult, parseAbi } = await import("viem");
    const abi = parseAbi(["function registry() view returns (address)", "function owner() view returns (address)", "function activeKey(uint8) view returns (address)", "function laneOf(address) view returns (uint8, bool)"]);
    const answer = (m: { id: number; method: string; params?: Array<{ data?: `0x${string}`; input?: `0x${string}` }> }) => {
      if (m.method === "eth_chainId") return "0x7c6";
      if (m.method === "eth_blockNumber") return "0xbac420";
      if (m.method !== "eth_call") throw new Error(`unexpected ${m.method}`);
      const data = (m.params?.[0]?.data ?? m.params?.[0]?.input)!;
      const call = decodeFunctionData({ abi, data });
      const out =
        call.functionName === "registry" ? snap.contracts.laneRegistry
        : call.functionName === "owner" ? owner
        : call.functionName === "activeKey" ? keys[Number(call.args[0])]
        : [0, false];
      return encodeFunctionResult({ abi, functionName: call.functionName, result: out as never });
    };
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      const asked: string[] = [];
      await page.route(/rpc\d?mainnet\.qie\.digital/, async (route) => {
        const body = JSON.parse(route.request().postData() ?? "null");
        const reply = (m: { id: number; method: string }) => (asked.push(m.method), { jsonrpc: "2.0", id: m.id, result: answer(m as never) });
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)) });
      });
      await page.goto(`${url}/playground/recorded`);
      await page.getByRole("button", { name: "Account", exact: true }).click();
      for (const k of Object.values(keys)) await page.getByText(`${k.slice(0, 6)}…${k.slice(-4)}`).first().waitFor({ timeout: 20_000 });
      expect(asked).toContain("eth_call");
      expect(await page.getByText(/local test chain/).count()).toBe(0);
      expect(await page.getByText(/Local chain/).count()).toBe(0);
      if (process.env.WEB_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.WEB_SCREENSHOT_DIR, "account-mainnet.png") });
    });
  });

  it("no other site can frame the pages; the wallet bundle loads only where it is needed", async () => {
    const r = await fetch(`${url}/`);
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await browse(async (b) => {
      const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
      const appkit = () => page.evaluate(() => !!customElements.get("w3m-modal"));
      await page.goto(`${url}/`, { waitUntil: "networkidle" });
      expect(await appkit()).toBe(false);
      await page.goto(`${url}/docs`, { waitUntil: "networkidle" });
      expect(await appkit()).toBe(false);
      // the header's Connect button still works: it loads the wallet stack and opens it
      await page.goto(`${url}/`, { waitUntil: "networkidle" });
      await page.locator("header").getByRole("button", { name: "Connect wallet" }).first().click();
      // the modal's own heading: its wallet list (WalletConnect and others) arrives later from Reown's API
      await page.locator("w3m-modal").getByText("Connect Wallet").first().waitFor({ timeout: 60_000 });
      // (not "networkidle": the wallet library keeps calls to its own hosts open, and they never answer here)
      await page.goto(`${url}/console`, { waitUntil: "load" });
      await page.waitForFunction(() => !!customElements.get("w3m-modal"), undefined, { timeout: 60_000 });
    });
  }, 180_000);
});
