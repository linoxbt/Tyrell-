import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { laneRegistryAbi } from "@tyrell/chain";
import { loadKey } from "@tyrell/storage";
import { randomId, randomSecret, type Sealer } from "./crypto.js";
import { ROLES, type AccountRecord, type Addresses, type Role, type ServiceStore } from "./store.js";
import { checksum, clientsFor } from "./verify.js";

/**
 * Imports a single-account home (the server's TYRELL_HOME before the service existed, /data/tyrell) as a
 * hosted account. Its passphrases come from TYRELL_PASS_<ROLE> (how the single-account server got them),
 * else its pass.d/<role> files, else its shared `pass` file. Each one is checked by decrypting that role's
 * keystore before anything moves; only then is the home moved under accounts/ and its plain passphrase
 * files deleted. Nothing is lost: keys, blobs, ingest state and the deployment file move as they are.
 * Returns the new record, or undefined when there is nothing to import.
 */
export async function migrateLegacyHome(legacy: string, store: ServiceStore, sealer: Sealer, portBase: number, env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log): Promise<AccountRecord | undefined> {
  if (!existsSync(join(legacy, "config.json"))) return undefined;
  if (store.list().some((a) => a.migratedFrom === legacy)) return undefined;
  const cfg = JSON.parse(readFileSync(join(legacy, "config.json"), "utf8")) as { chainId: number; acct: Hex; rpcs: string[]; store?: { kind: string; dir?: string } };
  const depFile = join(legacy, `deployment-${cfg.chainId}.json`);
  if (!existsSync(depFile)) throw new Error(`migration: ${legacy} has no deployment-${cfg.chainId}.json`);
  const dep = JSON.parse(readFileSync(depFile, "utf8")) as Record<string, string | number>;

  const pass: Partial<Record<Role, string>> = {};
  for (const role of ROLES) {
    const candidates = [env[`TYRELL_PASS_${role.toUpperCase()}`], fileIf(join(legacy, "pass.d", role)), fileIf(join(legacy, "pass"))].filter((x): x is string => !!x);
    const ok = candidates.map((c) => c.replace(/\r?\n$/, "")).find((c) => {
      try {
        loadKey(join(legacy, "keys", `${role}.json`), c, role);
        return true;
      } catch {
        return false;
      }
    });
    if (ok === undefined) throw new Error(`migration: no passphrase opens the ${role} key in ${legacy} (set TYRELL_PASS_${role.toUpperCase()})`);
    pass[role] = ok;
  }

  const [pub] = clientsFor(cfg.rpcs);
  const owner = checksum((await pub.readContract({ address: dep.laneRegistry as Address, abi: laneRegistryAbi, functionName: "owner" })) as Address);
  const addresses = JSON.parse(readFileSync(join(legacy, "keys", "addresses.json"), "utf8")) as Record<string, string>;

  const id = randomId();
  const rec: AccountRecord = {
    id,
    owner,
    mode: "hosted",
    chainId: cfg.chainId,
    status: "active",
    createdAt: new Date().toISOString(),
    activatedAt: new Date().toISOString(),
    addresses: Object.fromEntries(Object.entries(addresses).map(([k, v]) => [k, checksum(v)])) as Addresses,
    acct: cfg.acct,
    deployment: {
      laneRegistry: checksum(String(dep.laneRegistry)),
      memoryAnchor: checksum(String(dep.memoryAnchor)),
      tyrellLedger: checksum(String(dep.tyrellLedger)),
      guardedVault: checksum(String(dep.guardedVault)),
      token: checksum(String(dep.token)),
      startBlock: String(dep.startBlock),
    },
    port: store.nextPort(portBase),
    sealed: {
      pass: Object.fromEntries(ROLES.map((r) => [r, sealer.seal(pass[r]!, `${id}:pass:${r}`)])),
      apiToken: sealer.seal(randomSecret(32), `${id}:api-token`),
    },
    migratedFrom: legacy,
  };
  // round-trip every sealed passphrase before the plain copies go
  for (const r of ROLES) if (sealer.open(rec.sealed!.pass[r]!, `${id}:pass:${r}`) !== pass[r]) throw new Error("migration: sealing failed");

  const home = store.home(id);
  renameSync(legacy, home);
  // the config's paths pointed at the old home
  const c2 = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown> & { store?: { kind: string; dir?: string } };
  if (c2.store?.kind === "dir") c2.store.dir = join(home, "blobs");
  c2.deploymentFile = join(home, `deployment-${cfg.chainId}.json`);
  writeFileSync(join(home, "config.json"), `${JSON.stringify(c2, null, 2)}\n`, { mode: 0o600 });
  store.put(rec);
  // from here the sealed copies are the passphrases; drop the plain ones and the old view token
  rmSync(join(home, "pass.d"), { recursive: true, force: true });
  rmSync(join(home, "pass"), { force: true });
  rmSync(join(home, "api-token"), { force: true });
  for (const f of ["control.sock", "signer.sock"]) rmSync(join(home, f), { force: true });
  log(`migrated ${legacy} as hosted account ${id} (owner ${owner})`);
  return rec;
}

const fileIf = (p: string): string | undefined => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
