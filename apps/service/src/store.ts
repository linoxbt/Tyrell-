import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";

export const ROLES = ["user", "agent", "wallet", "control", "submitter", "signer", "data"] as const;
export type Role = (typeof ROLES)[number];

export interface DeploymentInput {
  laneRegistry: Address;
  memoryAnchor: Address;
  tyrellLedger: Address;
  guardedVault: Address;
  token: Address;
  startBlock: string;
}

/** One account in the service index (TYRELL_DATA_DIR/service.json). Secrets only ever appear sealed. */
export type Addresses = Record<Exclude<Role, "data">, Address>;

export interface AccountRecord {
  id: string;
  /** Checksummed owner wallet: owns the account's contracts; the only one who may see or operate it. */
  owner: Address;
  mode: "hosted" | "linked";
  chainId: number;
  status: "draft" | "active" | "error" | "archived";
  createdAt: string;
  activatedAt?: string;
  error?: string;
  /** hosted: public addresses of the generated keys, and the account id written into MemoryAnchor */
  addresses?: Addresses;
  acct?: Hex;
  deployment?: DeploymentInput;
  /** hosted: the account's control view API port on 127.0.0.1 */
  port?: number;
  /** hosted: each role's keystore passphrase and the view-API token, sealed under TYRELL_SERVICE_SECRET */
  sealed?: { pass: Partial<Record<Role, string>>; apiToken: string };
  /** linked: the owner's own control view API (self-hosted, CLI) */
  link?: { url: string; token: string };
  migratedFrom?: string;
}

/** The account index, written atomically (temp file + rename, 0600). */
export class ServiceStore {
  private accounts: AccountRecord[] = [];
  readonly file: string;

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(dataDir, "accounts"), { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "service.json");
    if (existsSync(this.file)) this.accounts = (JSON.parse(readFileSync(this.file, "utf8")) as { accounts: AccountRecord[] }).accounts;
  }

  home(id: string): string {
    return join(this.dataDir, "accounts", id);
  }

  list(): AccountRecord[] {
    return this.accounts.map((a) => ({ ...a }));
  }

  byOwner(owner: Address): AccountRecord[] {
    return this.list().filter((a) => a.owner.toLowerCase() === owner.toLowerCase());
  }

  /** The account if it exists and belongs to `owner`; undefined otherwise (callers answer 404 either way). */
  owned(id: string, owner: Address): AccountRecord | undefined {
    const a = this.accounts.find((x) => x.id === id);
    return a && a.owner.toLowerCase() === owner.toLowerCase() ? { ...a } : undefined;
  }

  put(rec: AccountRecord): void {
    const i = this.accounts.findIndex((a) => a.id === rec.id);
    if (i >= 0) this.accounts[i] = { ...rec };
    else this.accounts.push({ ...rec });
    this.save();
  }

  remove(id: string): void {
    this.accounts = this.accounts.filter((a) => a.id !== id);
    this.save();
  }

  nextPort(base: number): number {
    const used = new Set(this.accounts.map((a) => a.port).filter((p): p is number => p !== undefined));
    let p = base;
    while (used.has(p)) p++;
    return p;
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, accounts: this.accounts }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
