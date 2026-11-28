import { isAddressEqual } from "viem";
import { deploymentOwner, liveView } from "@/lib/console-server";
import { sessionOf, sessionSecret } from "@/lib/session";

export const dynamic = "force-dynamic";

const no = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/**
 * The console's data: control's live view (TYRELL_API_URL, proxied server-side with TYRELL_API_TOKEN), and
 * only to the signed-in owner of that deployment (LaneRegistry.owner() on-chain). There is no demo fallback:
 * the recorded run lives on the playground (/playground/recorded, read from /snapshot.json).
 *   401 not signed in · 404 no live deployment configured · 403 signed in, but not the owner
 */
export async function GET(req: Request) {
  if (!sessionSecret()) return no("sign-in is not configured", 503);
  const s = sessionOf(req);
  if (!s) return no("not signed in", 401);
  let live;
  try {
    live = await liveView();
  } catch (e) {
    return no(`the deployment's control did not answer: ${(e as Error).message}`, 502);
  }
  if (!live) return no("no-deployment", 404);
  if ((!live.laneRegistry && !live.memoryAnchor) || !Number.isInteger(live.chainId)) return no("the view names no LaneRegistry", 502);
  let owner;
  try {
    owner = await deploymentOwner(live.chainId, live);
  } catch (e) {
    return no((e as Error).message, 502);
  }
  if (!isAddressEqual(owner, s.address)) return no("not-owner", 403);
  return new Response(live.text, { headers: { "content-type": "application/json", "x-tyrell-source": "live", "cache-control": "private, no-store" } });
}
