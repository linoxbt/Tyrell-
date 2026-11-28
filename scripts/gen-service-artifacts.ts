/**
 * Writes apps/service/src/artifacts.json: the runtime bytecode of the four core contracts with their
 * immutable-variable ranges, from contracts/out. The hosted service compares an account's deployed
 * contracts against it (masking the immutables, which differ per deployment) before activating it.
 *   pnpm gen:service           write
 *   pnpm gen:service --check   exit 1 if out of date (run by the service tests)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const out = new URL("apps/service/src/artifacts.json", root);
const NAMES = ["LaneRegistry", "MemoryAnchor", "TyrellLedger", "GuardedVault"] as const;

const arts: Record<string, { runtime: string; immutables: Array<[number, number]> }> = {};
for (const n of NAMES) {
  const a = JSON.parse(readFileSync(new URL(`contracts/out/${n}.sol/${n}.json`, root), "utf8")) as {
    deployedBytecode: { object: string; immutableReferences?: Record<string, Array<{ start: number; length: number }>> };
  };
  const ranges = Object.values(a.deployedBytecode.immutableReferences ?? {})
    .flat()
    .map((r) => [r.start, r.length] as [number, number])
    .sort((x, y) => x[0] - y[0]);
  arts[n] = { runtime: a.deployedBytecode.object, immutables: ranges };
}
const body = `${JSON.stringify(arts)}\n`;
const current = existsSync(out) ? readFileSync(out, "utf8") : "";
if (process.argv.includes("--check")) {
  if (current !== body) {
    console.error("apps/service/src/artifacts.json is out of date: run `pnpm gen:service`");
    process.exit(1);
  }
  console.log("service artifacts are up to date");
} else if (current !== body) {
  writeFileSync(out, body);
  console.log("wrote apps/service/src/artifacts.json");
}
