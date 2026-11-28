---
title: Web Console and Wallet
description: Sign in to the Tyrell console with your owner wallet, see your deployment live, open any item's page, explore the recorded run on the playground, and manage lane keys from the browser.
---

The web app in `apps/web` is the human's window into Tyrell. It shows what the agent remembers, where each memory came from, what was blocked and why, and lets the owner wallet act on lane keys. It never holds a key that can write memories or pay.

## Pages

| Path | What it is |
| --- | --- |
| `/` | The landing page; its dashboard shows real figures from the projection |
| [`/console`](/console) | The operator console: your own deployment, after you sign in with its owner wallet |
| [`/start`](/start) | Get started: connect your owner wallet, then the setup commands |
| [`/playground`](/playground) | Live, in-browser demonstrations of the guarantees |
| [`/demo`](/demo) | The same console with a recorded run on QIE mainnet, read-only, no sign-in |
| `/docs` | This documentation |

## Signing in and data

The console is behind **Sign-In with Ethereum**, checked by the server:

1. Connect a wallet and press **Sign in**. The wallet signs one message (EIP-4361): this site's domain, a one-time nonce from `/api/auth/nonce`, QIE's chain id and an expiry. It is not a transaction and costs nothing.
2. `/api/auth/verify` checks the domain, the nonce (kept signed in an httpOnly cookie for 10 minutes), the expiry, the chain (QIE mainnet 1990, testnet 1983, or the live deployment's own chain) and the signature, then sets a session cookie: your address and an expiry of at most 12 hours, signed with HMAC-SHA256 under `SESSION_SECRET`. The verify and sign-out calls accept only same-origin JSON.
3. `/api/view` serves the console's data only to that session, and only if its address is the deployment's owner: the server reads `LaneRegistry.owner()` on-chain through the chain's public RPC (`TYRELL_OWNER_RPC_URL` overrides it) and caches it for a minute.

| `/api/view` answers | When | The console shows |
| --- | --- | --- |
| 200 | Signed in as the owner, and the account is active on the hosted service (or `TYRELL_API_URL` is set and control answers) | Your deployment, live |
| 401 | Not signed in | **Sign in to open your console** |
| 403 `not-owner` | Signed in, but another wallet owns the deployment | **This wallet does not own the deployment** |
| 404 `no-account` | With the hosted service: this wallet has no active account | **Create your Tyrell account** |
| 404 `no-deployment` | Without the hosted service: no `TYRELL_API_URL` on the server | **Connect your Tyrell** (set one up with the CLI, then connect it) |
| 503 | No `SESSION_SECRET` on the server | **Sign-in is not set up on this server** |

The data is control's read-only API (`GET /api/view` on `127.0.0.1:7878`), proxied server-side with `TYRELL_API_TOKEN` as the bearer token. There is no demo fallback: the recorded run is on the playground. The console refreshes every 15 seconds while the tab is visible, pauses when you switch away, and refreshes again when you come back. The header shows the signed-in address and **Sign out**; disconnecting the wallet signs out too.

```sh
# on the machine that runs control (control writes its token to TYRELL_HOME/api-token)
TYRELL_API_URL=http://127.0.0.1:7878 TYRELL_API_TOKEN=$(cat ~/.tyrell/api-token) \
  SESSION_SECRET=$(openssl rand -hex 32) pnpm web:dev   # then sign in at http://localhost:3000/console
```

> [!IMPORTANT]
> The browser never talks to control directly; the Next.js server proxies it, and only for the owner's session. Control's view API answers only with its bearer token and only to a loopback `Host` (`127.0.0.1`, `localhost` or `[::1]`), so a hosted console reaches it through a tunnel: either list the tunnel's host name in `TYRELL_API_HOSTS`, or have the tunnel rewrite `Host` to `127.0.0.1`. The view contains decrypted memory bodies.

### Your account on the hosted service

With `TYRELL_SERVICE_URL` set (the hosted site), every wallet can have its own Tyrell account. A signed-in wallet with none sees **Create your Tyrell account** and picks one of two ways:

- **Use Tyrell in the app.** Six steps, each confirmed in your wallet, and resumable after a refresh: the service creates the account's working keys (you see their addresses); your wallet deploys the four contracts, exactly as `contracts/script/Deploy.s.sol` does (LaneRegistry, MemoryAnchor, TyrellLedger and GuardedVault, all owned by your wallet, on QUSDC on mainnet); registers the four lane keys; sets the vault's daily cap; sends QIE to the account's two gas addresses (about 0.02 each); and the service checks it all on-chain and starts the account. **Discard this setup** throws away an unfinished one.
- **Use the CLI on my computer.** Install and run Tyrell yourself (your keys stay on your machine), then link control's view API (a public `https://` URL through a tunnel, and its token) so this console shows it. The console still serves it only to the deployment's on-chain owner.

On a hosted account the console also acts, through this site's server (never from the browser to the service directly):

| Where | Action |
| --- | --- |
| Decisions tab | **Ask your agent**: one agent turn; the reply and the decisions it made, each opening its page. **Tell Tyrell**: record an instruction as your own (user-lane) statement |
| Overview, Payees | **Add a payee** by **QIE ID** (name.qie: **Check this QIE ID** shows the address it resolves to, checked both ways, before anything is signed) or by address, with a label and caps per payment and per day; a payee's page has **Remove this payee** |
| An incident's page | **Preview the quarantine** (what it would exclude), then **Quarantine** with a reason |
| A seed's page | **Release this quarantine** with a reason |
| Account tab | **Gas for your account**: both gas addresses' balances and **Top up from my wallet**; the Overview warns when they run low |

Every action shows its progress and the service's answer: nothing is shown as done until the service says so, and errors (including each reason an activation was refused) are shown as they come. A linked, self-hosted account is read-only here: you act on it with the CLI.

### The recorded run

[`/demo`](/demo) is the same console, read-only and without sign-in, fed from the static file `apps/web/public/snapshot.json`: a run of every process on QIE mainnet (see `docs/MAINNET-RUN.md`). It says **Recorded run on QIE mainnet · read-only** above the tabs. To record a new one from a running control process:

```sh
pnpm tyrell snapshot --out apps/web/public/snapshot.json                    # memory contents left out
pnpm tyrell snapshot --out apps/web/public/snapshot.json --include-bodies   # for demo data you mean to publish
```

## Console tabs

| Tab | Shows |
| --- | --- |
| Overview | Verified memories, decisions, untrusted reads and payments blocked; the R0–R5 policy trace of the latest decision; latest decisions; payees with caps; quarantine seeds; recent memories |
| Lineage | The lineage graph of the last 60 memories: sources to memories (dashed) and parent to child (solid), coloured by lane |
| Blast radius | Pick a seed; see every memory and decision it reaches |
| Decisions | Every payment decision with its verdict, reasons, transaction link and the memories the model had read (its parents) |
| Timeline | Every memory with block, lane, kind and class (cards on phones) |
| Incidents | Sentinel incidents with score, rules, source and, when the AI judge ran, its category, confidence and reason. Each opens its own page |
| Account | Your wallet, your role on this deployment, the four lane keys, and add, replace and revoke for the owner |

Every item opens its own page, kept in the address so links and the browser's back button work, and **← All …** returns to its list:

| Click | Opens |
| --- | --- |
| A stat card | Its list: memories (Timeline), decisions, incidents, or the blocked payments only |
| The policy trace, a decision, **See details →** | The decision: verdict, amount and recipient (explorer link), label and whether it is a registered payee, outcome and transaction, the R0–R5 trace with the reasons, what the agent said, everything the model had read (each one opens), and the decision record |
| A memory (recent memories, timeline rows, anything a page lists) | The memory: what it says (or that its text stays on the owner's machine), what it was built from and what was built from it, its quarantine seeds, the payment decisions that read it, and its record (class, lane, block, signer, content id, verification, sources) |
| A payee | The payee: address, token, caps, status, the payments to it, and any proposals that used its label for another address |
| A quarantine seed | The seed: type, value, status, the incident it came from, the memories it covers and the decisions they reach, and **See blast radius →** |
| A node in the lineage graph or blast radius | A short panel under the graph, with **Open details →** |

Everything can be reached from the keyboard too (Tab, then Enter or Space).

### Links into the console

| Link | Opens |
| --- | --- |
| `/console?incident=<memory id>` | That incident's page |
| `/console?decision=<memory id>` | That decision's page |
| `/console?memory=<memory id>` | That memory's page |
| `/console?payee=<payee id or label>` | That payee's page |
| `/console?seed=<seedId>` | That quarantine seed's page |
| `/console?tab=blast&seed=<seedId>` | The blast radius of that seed, as printed by `tyrell blast <seedId>` |
| `/console?tab=<tab>` | A tab: `overview`, `graph`, `blast`, `decisions`, `timeline`, `incidents` or `account` (`&filter=blocked` on `decisions`) |

The same links work on `/demo`.

### Incident pages

Clicking an incident (**See details →**) opens its own page at `/console?incident=<memory id>`. It shows the score and level; the source with an explorer link; what arrived (the memory body, when the recording keeps it); why the alarm went off (each rule that matched and its points); the AI judge's verdict, if it ran; the quarantine seeds that cover it, with a link to their blast radius, or the `tyrell quarantine --source` command to seed one; the payments it touched (each opens); and the memory record, which links to the memory's own page. **← All incidents** always returns to the list, even when the page was opened from a link.

## Connecting a wallet

The wallet is how the human proves ownership and acts as owner from the browser. Connecting shares only your address. Tyrell never asks for a seed phrase.

### Reown AppKit (recommended)

When `NEXT_PUBLIC_REOWN_PROJECT_ID` is set at build time, the connection runs on [Reown AppKit](https://reown.com/appkit) with the wagmi adapter:

- Browser wallets over EIP-6963. QIE Wallet (rdns `me.qiewallet`) is listed as installed when present; when it is not, a QIE Wallet entry links to its Chrome Web Store, App Store and Google Play pages.
- Mobile wallets over WalletConnect, by QR code or deep link, and Reown's wallet directory.
- QIE Mainnet and QIE Testnet configured as networks, QIE Mainnet first. Other chains, such as a local demo chain, still work through the wallet's own provider.
- Email and social logins, swaps, on-ramp, send, receive, history and analytics are all disabled: the owner must be a wallet you hold.

To enable it, create a project at `dashboard.reown.com`, add your site's domain to its allowlist and set the variable (see `apps/web/.env.example`). The project id is public by design; the domain allowlist restricts where it works.

The wallet code loads only where it is needed: at once on the console and the get-started page, and elsewhere on the first click of **Connect wallet** (or in the background for a returning visitor), so the landing page and the docs stay light.

### Browser wallets only

Without a project id (or with `NEXT_PUBLIC_WALLET_MODE=injected`), the web app uses its own picker: wallets announced over EIP-6963, QIE Wallet first, with `window.ethereum` as a fallback. It reconnects silently to the last wallet (using `eth_accounts`, which never prompts). If no wallet is found, it suggests opening the page in the QIE Wallet app's browser on a phone, or installing the QIE Wallet extension on a computer.

### Signing in

Signing in is an EIP-4361 ("Sign-In with Ethereum") message:

```text
tyrell-mu.vercel.app wants you to sign in with your Ethereum account:
0x…

Sign in to Tyrell. This proves you hold this wallet. It is not a transaction and costs nothing.

URI: https://tyrell-mu.vercel.app
Version: 1
Chain ID: 1990
Nonce: …
Issued At: …
Expiration Time: …
```

The nonce comes from the server (`/api/auth/nonce`). The page asks the wallet to sign the message (`personal_sign`), and the server checks it (`/api/auth/verify`) and sets the session cookie, valid for 12 hours (see [Signing in and data](#signing-in-and-data)). The session cookie is httpOnly: page scripts cannot read it. **Sign out**, or disconnecting the wallet, clears it.

### Networks

If your wallet is on another network, the wallet sheet offers **QIE Mainnet** (chain 1990) and **QIE Testnet** (chain 1983). It calls `wallet_switchEthereumChain` and, if the wallet does not know QIE yet, `wallet_addEthereumChain` with the QIE RPCs and explorer.

## The Account tab

The Account tab reads the deployment the console is showing:

1. `MemoryAnchor.registry()` gives the `LaneRegistry` address.
2. `LaneRegistry.owner()` gives the owner.
3. `LaneRegistry.activeKey(lane)` for lanes 1 to 4 gives the current keys.
4. `LaneRegistry.laneOf(yourAddress)` tells whether your address is itself a lane key.

Reads go through your wallet when it is on the deployment's chain, and through a public QIE RPC otherwise. Your role is **Owner** if your address is the registry's owner, a lane key if it is bound to a lane, and **Viewer** otherwise; until the registry has been read it shows as unknown.

If the deployment is on a local test chain (chain 31337), there is no public RPC to read it from. The tab says so in plain words, and the keys are managed from the CLI on that machine (`pnpm tyrell revoke`). The page never offers to add or switch your wallet to a local chain. On the recorded run (QIE mainnet) the tab reads the real keys through QIE's public RPC.

### Adding, replacing and revoking lane keys

If you are the owner and your wallet is on the deployment's chain, each lane shows **Add key** when it has no active key, and **Replace** and **Revoke** when it has one.

- **Add key** sends `LaneRegistry.addLaneKey(lane, key)`.
- **Replace** sends `LaneRegistry.rotateLaneKey(oldKey, newKey, reason)`: the old key is revoked and the new one bound in one transaction.
- **Revoke** sends `LaneRegistry.revokeLaneKey(key, reason)`. A revoked key stops at once (`MemoryAnchor` refuses anything it signs) and can never be re-added.

For a new key you choose where it comes from:

| Option | What happens |
| --- | --- |
| **Create a new key here** | Enter a password twice and press **Create and download**. The key is generated and encrypted in the page and saved as `<role>.json`, in the exact keystore format the processes read (with the role MAC). It is made once per attempt: retrying reuses it, and **Download again** saves another copy. The transaction button stays disabled until you tick **I saved `<role>.json`**. Put the file in `TYRELL_HOME/keys/` and the password in that role's passphrase file (`TYRELL_HOME/pass.d/<role>`) |
| **Use a key I already have** | Paste the address of a key you made with `pnpm tyrell setup keys` (from `keys/addresses.json`) |

Replace and revoke ask for a reason, which is recorded on-chain. The page waits for the receipt: if the transaction reverts it says **The transaction failed on-chain, so nothing changed**, and you can try again.

> [!NOTE]
> Creating a key in the browser is a deliberate exception to NFR-01 ("no private key in the browser"): the secret exists briefly in the tab, and only the encrypted file leaves it. If that matters to you, use **Use a key I already have**. See [Known limitations](/docs/security/limitations#lane-keys-can-be-created-in-the-browser).

From the terminal, `tyrell revoke --lane <user|agent|wallet|control> [--rotate]` does the same from a local page.

> [!WARNING]
> Revoking the control or signer path stops payments and anchoring until a new key is registered. Revoking is the emergency stop; replacing is the recovery.

## The get-started page

[`/start`](/start) walks a new owner through setup:

| Step | Where | Done when |
| --- | --- | --- |
| 1. Get QIE Wallet | Browser | A wallet is detected or connected |
| 2. Connect and sign in | Browser | A valid sign-in session exists |
| 3. Use the QIE network | Browser | The wallet is on chain 1990 or 1983 |
| 4. Install | Your computer | — |
| 5. Create your agent's keys and deploy | Your computer | — |
| 6. Register the keys with your wallet | Your computer | — |
| 7. Start Tyrell | Your computer | — |
| 8. Add who your agent may pay, then let it work | Your computer | — |
| 9. Watch it here | Your computer | — |

Steps 4 to 9 show the exact commands with copy buttons, and the deploy command is pre-filled with your connected address as `--owner`.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `NEXT_PUBLIC_REOWN_PROJECT_ID` | Build | Enables Reown AppKit; browser wallets only when unset |
| `NEXT_PUBLIC_WALLET_MODE` | Build | `reown` or `injected` to force a wallet stack |
| `TYRELL_API_URL` | Server | Control's read-only API for live mode |
| `TYRELL_API_TOKEN` | Server | Control's view API token, sent as `Authorization: Bearer` |
| `TYRELL_SERVICE_URL`, `TYRELL_SERVICE_TOKEN` | Server | The hosted Tyrell service: accounts for every wallet, and the console's actions |
| `FORTYTWO_API_KEY` | Server | The playground's live AI demo |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Server | Optional shared rate limit for the AI demo |
| `TYRELL_SITE_URL` | Build | Absolute URL for social cards; defaults to the Vercel production domain, then `https://tyrell-mu.vercel.app` |

The site sends `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` on every page, so no other site can frame it.

See [Configuration](/docs/reference/configuration) for every variable.
