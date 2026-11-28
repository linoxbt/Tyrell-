import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ProjectionDb } from "@tyrell/storage";

/**
 * Sentinel incidents are local detection notes kept in each account's projection cache, not chain state,
 * so moving an account to this server leaves them behind. A deploy may carry them in
 * <seed>/incidents/<accountId>.json ([{memory_id, json}] rows, as exported from the old cache); on start
 * they are added to that account's cache. Inserts skip incidents already present, so it runs harmlessly
 * on every start. Rows for unknown accounts or with a malformed memory id are ignored.
 */
export function restoreIncidents(seedDir: string | undefined, accounts: string[], home: (id: string) => string, log: (s: string) => void = console.log): number {
  if (!seedDir) return 0;
  const dir = join(seedDir, "incidents");
  if (!existsSync(dir)) return 0;
  let added = 0;
  for (const file of readdirSync(dir)) {
    const id = file.replace(/\.json$/, "");
    if (!file.endsWith(".json") || !accounts.includes(id) || !existsSync(home(id))) continue;
    const rows = JSON.parse(readFileSync(join(dir, file), "utf8")) as Array<{ memory_id?: unknown; json?: unknown }>;
    if (!Array.isArray(rows)) continue;
    const db = new ProjectionDb(join(home(id), "projection.sqlite"));
    try {
      const before = db.incidents().length;
      for (const r of rows) {
        if (typeof r.memory_id !== "string" || !/^0x[0-9a-f]{32}$/.test(r.memory_id) || typeof r.json !== "string") continue;
        db.addIncident(r.memory_id, JSON.parse(r.json));
      }
      const n = db.incidents().length - before;
      added += n;
      log(`[service] account ${id}: ${n} incident(s) restored from the seed`);
    } finally {
      db.close();
    }
  }
  return added;
}
