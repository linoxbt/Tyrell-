import { getAddress, isAddress, isAddressEqual, type Address } from "viem";
import { deploymentOwner, liveView } from "@/lib/console-server";
import { accountsOf, ACCOUNT_ID, serviceConfigured, serviceFetch } from "@/lib/service";
import { sessionOf, sessionSecret } from "@/lib/session";

export const dynamic = "force-dynamic";

const no = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/**
 * The console's data, only to the signed-in owner (LaneRegistry.owner() on-chain), never a demo (the
 * recorded run lives on the playground, read from /snapshot.json).
 *  - With the hosted service (TYRELL_SERVICE_URL): the owner's account (?account=<id>, else the first active
 *    one), from the service.
 *  - Otherwise: control's live view at TYRELL_API_URL (with TYRELL_API_TOKEN).
 *   401 not signed in · 404 no account / no deployment configured · 403 signed in, but not the owner
 */
export async function GET(req: Request) {
  if (!sessionSecret()) return no("sign-in is not configured", 503);
  const s = sessionOf(req);
  if (!s) return no("not signed in", 401);

  let text: string;
  let where: { chainId: number; laneRegistry?: Address; memoryAnchor?: Address };
  if (serviceConfigured()) {
    const want = new URL(req.url).searchParams.get("account");
    if (want !== null && !ACCOUNT_ID.test(want)) return no("bad account id", 400);
    const mine = await accountsOf(s.address);
    if (mine.status !== 200) return no(mine.error ?? "the Tyrell service did not answer", mine.status === 404 ? 502 : mine.status);
    const acc = (mine.accounts ?? []).find((a) => a.status === "active" && (want === null || a.id === want));
    if (!acc) return no("no-account", 404);
    const r = await serviceFetch(s.address, "GET", `/v1/accounts/${acc.id}/view`, undefined, 15_000);
    if (r.status !== 200) return no(String(r.json.error ?? `the Tyrell service answered ${r.status}`), r.status === 404 ? 404 : 502);
    text = JSON.stringify(r.json);
    where = viewWhere(r.json);
  } else {
    let live;
    try {
      live = await liveView();
    } catch (e) {
      return no(`the deployment's control did not answer: ${(e as Error).message}`, 502);
    }
    if (!live) return no("no-deployment", 404);
    text = live.text;
    where = live;
  }
  if ((!where.laneRegistry && !where.memoryAnchor) || !Number.isInteger(where.chainId)) return no("the view names no LaneRegistry", 502);
  let owner;
  try {
    owner = await deploymentOwner(where.chainId, where);
  } catch (e) {
    return no((e as Error).message, 502);
  }
  if (!isAddressEqual(owner, s.address)) return no("not-owner", 403);
  return new Response(text, { headers: { "content-type": "application/json", "x-tyrell-source": "live", "cache-control": "private, no-store" } });
}

function viewWhere(doc: Record<string, unknown>): { chainId: number; laneRegistry?: Address; memoryAnchor?: Address } {
  const c = (doc.contracts ?? {}) as Record<string, unknown>;
  const a = (k: string) => (typeof c[k] === "string" && isAddress(c[k] as string) ? getAddress(c[k] as string) : undefined);
  const reg = a("laneRegistry");
  const anchor = a("memoryAnchor");
  return { chainId: Number(doc.chainId), ...(reg ? { laneRegistry: reg } : {}), ...(anchor ? { memoryAnchor: anchor } : {}) };
}
