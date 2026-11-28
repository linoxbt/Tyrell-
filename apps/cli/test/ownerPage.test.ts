import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { ownerPageHtml, type OwnerTx } from "../src/setup.js";

const OWNER = "0x598d38471923034972FABf42D8eaBc60AE32ebfd" as const;
const A = "0x00000000000000000000000000000000000000a1" as const;
const B = "0x00000000000000000000000000000000000000b2" as const;
const TOPIC = `0x${"ab".repeat(32)}` as const;
const ID1 = `0x${"0".repeat(63)}1` as const;

const txs: OwnerTx[] = [
  { label: "first", to: A, data: "0x01" },
  { label: "register", to: B, data: "0x02", expectLog: { address: B, topics: [TOPIC, ID1], why: "not agent #1" } },
  { label: "link", to: A, data: "0x03" },
];

/** Opens the page with a wallet that mines each transaction; `receipt` shapes what each one returns. */
async function run(html: string, receipt: (i: number) => { status: string; logs: Array<{ address: string; topics: string[] }> }) {
  const { chromium } = (await import(createRequire(import.meta.url).resolve("playwright"))) as typeof import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const sent: string[] = [];
    await page.exposeFunction("__wallet", (method: string, params: string) => {
      const p = JSON.parse(params) as Array<{ data?: string }>;
      if (method === "eth_requestAccounts") return [OWNER];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") return (sent.push(p[0]!.data!), `0x${String(sent.length).padStart(64, "0")}`);
      if (method === "eth_getTransactionReceipt") return receipt(sent.length - 1);
      throw new Error(method);
    });
    await page.addInitScript(() => {
      (window as unknown as { qie: unknown }).qie = { request: ({ method, params }: { method: string; params?: unknown }) => (window as unknown as { __wallet: (m: string, p: string) => unknown }).__wallet(method, JSON.stringify(params ?? [])) };
    });
    await page.route("http://owner.test/", (r) => r.fulfill({ contentType: "text/html", body: html }));
    await page.goto("http://owner.test/");
    await page.click("#go");
    await page.waitForFunction(() => /All done|All sent|Stopped/.test(document.getElementById("status")!.textContent ?? ""), undefined, { timeout: 60_000 });
    return { status: (await page.textContent("#status"))!, sent };
  } finally {
    await browser.close();
  }
}

describe("owner page", () => {
  const page = (waitEach: boolean) => ownerPageHtml({ chainId: 1990, chainName: "QIE Mainnet", rpcUrls: ["https://rpc1mainnet.qie.digital"], owner: OWNER, txs, waitEach, intro: ["<b>not html</b> & safe"], title: "Take over" });

  it("escapes the intro and marks its one data line as public for the key scanner", () => {
    const html = page(true);
    expect(html).toContain("&lt;b&gt;not html&lt;/b&gt; &amp; safe");
    expect(html).not.toContain("<b>not html</b>");
    const cfg = /const cfg = (\{.*\}); \/\/ key-scan: allow/.exec(html);
    expect(cfg).not.toBeNull();
    expect(JSON.parse(cfg![1]!)).toMatchObject({ waitEach: true, owner: OWNER, chainIdHex: "0x7c6" });
  });

  it("with waitEach, sends each transaction only after the previous one is mined, and checks the expected log", async () => {
    const ok = await run(page(true), (i) => ({ status: "0x1", logs: i === 1 ? [{ address: B, topics: [TOPIC, ID1] }] : [] }));
    expect(ok.status).toContain("All done");
    expect(ok.sent).toEqual(["0x01", "0x02", "0x03"]);
  }, 120_000);

  it("stops at a reverted transaction, and when the expected log is missing (e.g. another agent id)", async () => {
    const reverted = await run(page(true), (i) => ({ status: i === 0 ? "0x0" : "0x1", logs: [] }));
    expect(reverted.status).toContain("transaction 1 reverted");
    expect(reverted.sent).toEqual(["0x01"]);
    const wrongId = await run(page(true), () => ({ status: "0x1", logs: [{ address: B, topics: [TOPIC, `0x${"0".repeat(63)}2`] }] }));
    expect(wrongId.status).toContain("not agent #1");
    expect(wrongId.sent).toEqual(["0x01", "0x02"]);
  }, 120_000);
});
