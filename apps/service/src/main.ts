/**
 * The hosted Tyrell service (one server, many accounts):
 *   TYRELL_SERVICE_TOKEN   the web server's bearer token (required, >= 32 characters)
 *   TYRELL_SERVICE_SECRET  master secret sealing each account's passphrases and tokens (required, >= 32)
 *   TYRELL_DATA_DIR        the persistent volume (default /data): service.json and accounts/<id>/
 *   PORT                   the gateway's port (default 8080)
 * On first start it imports a single-account home at <data>/tyrell (the server before the service).
 * TYRELL_SEED_DIR (optional) is copied there first when that home was never seeded nor imported: an
 * encrypted seed (keystores, blobs, config) whose passphrases come from TYRELL_PASS_<ROLE>.
 */
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gateway } from "./gateway.js";
import { restoreIncidents } from "./restore.js";
import { Sealer } from "./crypto.js";
import { TyrellService } from "./service.js";

const token = process.env.TYRELL_SERVICE_TOKEN ?? "";
const sealer = new Sealer(process.env.TYRELL_SERVICE_SECRET ?? "");
const service = new TyrellService({
  dataDir: process.env.TYRELL_DATA_DIR ?? "/data",
  sealer,
  portBase: Number(process.env.TYRELL_ACCOUNT_PORT_BASE ?? 9100),
  ...(process.env.TYRELL_RUN_DIR ? { runDir: process.env.TYRELL_RUN_DIR } : {}),
  ...(process.env.TYRELL_LEGACY_HOME ? { legacyHome: process.env.TYRELL_LEGACY_HOME } : {}),
});
const legacy = process.env.TYRELL_LEGACY_HOME ?? join(process.env.TYRELL_DATA_DIR ?? "/data", "tyrell");
const seed = process.env.TYRELL_SEED_DIR;
if (seed && existsSync(join(seed, "config.json")) && !existsSync(legacy) && !service.store.list().some((a) => a.migratedFrom === legacy)) {
  cpSync(seed, legacy, { recursive: true });
  console.log(`[service] seeded ${legacy} from ${seed}`);
}
restoreIncidents(seed, service.store.list().map((a) => a.id), (id) => service.store.home(id));
const server = gateway({ service, token });
await service.start();
const port = Number(process.env.PORT ?? 8080);
server.listen(port, "0.0.0.0", () => console.log(`[service] gateway on :${port}; ${service.store.list().length} account(s)`));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    console.log(`[service] ${sig}: stopping`);
    server.close();
    void service.stop().then(() => process.exit(0));
  });
