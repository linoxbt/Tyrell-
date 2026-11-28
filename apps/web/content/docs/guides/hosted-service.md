---
title: Hosted Service
description: Use Tyrell from the web app with nothing to install: the hosted service runs your account's signer, control and sentinel around the clock, while your wallet owns the contracts and the vault. Or run it yourself with the CLI and link it.
---

There are two ways to run Tyrell. Both use the same contracts on QIE, and in both your wallet owns them.

| | Hosted (web app) | Self-hosted (CLI) |
| --- | --- | --- |
| Install | Nothing | Node.js and the repository |
| Working keys | Generated and held by the service, encrypted | On your machine |
| Signer, control, sentinel | Run by the service, always on | Run by you (`tyrell control start`, …) |
| Console | Your account's live data after you sign in | Live too, once you [link](#linking-a-self-hosted-tyrell) your control |
| Gas | You top up your account's two gas addresses | You fund your own keys |

## What the service holds, and what it cannot do

A hosted account has seven working keys: user, agent, wallet, control, submitter, signer and data. The service generates them when you create the account and keeps each in Tyrell's encrypted keystore format. Their passphrases are random, one per key, and are stored only sealed (AES-256-GCM) under the service's master secret. They are unsealed into private files outside the data volume only while the service runs. Each process receives only its own keys' passphrases: the signer only the signer's, control only control's, the submitter's and the data key's, the sentinel only the wallet key's, and Steward only the agent key's.

Your wallet stays in charge of everything that matters:

- It **owns** the account's LaneRegistry, MemoryAnchor and GuardedVault (you deploy them from your wallet).
- It **revokes or replaces** any working key from the console's Account tab; a revoked key is dead on-chain at once.
- It **sets the vault's caps** and **holds the funds**: the vault pays only registered payees, within per-payment and daily caps, whatever any working key signs.
- It can **withdraw** from the vault, and **pause** it.

So the service can operate your account within your caps, but it cannot take your funds, raise your caps or keep a key you revoke. Trust it the way you would trust any operator holding hot keys: if you would rather nobody else held them, run Tyrell yourself.

All accounts on one service run as the same OS user, so a compromise of the server reaches every hosted account's working keys (not their owners' wallets). That is a documented limitation of the single-server layout.

## Creating a hosted account

The console walks you through it after you sign in with your wallet:

1. **Create** the account: the service makes its seven keys and an account id.
2. **Deploy** your four contracts from your wallet (four transactions): LaneRegistry (you own it), MemoryAnchor (your account id and the account's submitter), TyrellLedger, GuardedVault (you are its admin; the account's signer may pay). On QIE mainnet the vault's token is QUSDC.
3. **Register** the four lane keys and set the vault's daily cap (five transactions).
4. **Top up** gas: a little QIE to the account's submitter (it records memories) and signer (it sends payments). The console shows both balances and warns when one runs low.
5. **Activate**: the service checks everything on-chain, through two RPC endpoints that must agree. It confirms that each contract runs Tyrell's exact code, that you own the registry, that the four active lane keys are the account's, that MemoryAnchor's account id and submitter are the account's, and that you are the vault's admin and the account's signer holds its signer role. Any mismatch is reported in plain words and nothing starts. Then the account's signer, control and sentinel start.

## Linking a self-hosted Tyrell

If you run Tyrell with the CLI, the console can still show your data: expose control's view API through a tunnel (see [the web console guide](/docs/guides/web-console-and-wallet)) and link its URL and token from the console. The service reads the view once, checks on-chain that your wallet owns that deployment, stores the URL and token sealed, and from then on fetches your view through it. The link is read-only: memories, payments and quarantines stay on your machine's CLI.

## The service's API

The web app's server talks to the service; your browser never does. Every `/v1` request carries the web server's bearer token and the signed-in owner's address, and only that owner's accounts are visible (anything else is a 404).

| Method and path | Does |
| --- | --- |
| `GET /healthz` | Liveness (public, no data) |
| `GET /v1/me` | Your accounts |
| `POST /v1/accounts` `{chainId}` | A new hosted account (at most three unfinished at once) |
| `DELETE /v1/accounts/:id` or `POST /v1/accounts/:id/delete` | Delete an unfinished account |
| `POST /v1/accounts/:id/activate` `{deployment}` | Check the deployment on-chain and start the account |
| `POST /v1/accounts/link` `{url, token}` | Link a self-hosted Tyrell |
| `GET /v1/accounts/:id/view` | The account's view document |
| `GET /v1/accounts/:id/balance` | Gas balances of the submitter and signer |
| `POST /v1/accounts/:id/say` `{text}` | Record a statement (user key) |
| `POST /v1/accounts/:id/payees` `{label, address, capPerTx, capPerDay}` | Add a payee |
| `DELETE /v1/accounts/:id/payees/:label` or `POST /v1/accounts/:id/removepayee/:label` | Remove a payee |
| `POST /v1/accounts/:id/steward` `{message}` | One turn of your agent (needs a model on the service) |
| `POST /v1/accounts/:id/quarantine` `{type, value, reason, preview?}` | Preview or seed a quarantine |
| `POST /v1/accounts/:id/release` `{seedId, reason}` | Release a seed |

Requests are validated and size-limited, and rate-limited per owner (agent turns more tightly). Each account's operations run one at a time.

Configuration: [Hosted service variables](/docs/reference/configuration#hosted-service-variables).
