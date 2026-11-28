---
title: Known Limitations
description: Residual risks and design trade-offs in Tyrell, stated plainly, with what mitigates each one.
---

These are the known limits of the current design. Each is stated with what it means in practice and what mitigates it.

## Key separation needs one OS user per process

Invariant I-12 is fully enforced only when each process runs as its own OS user, so the file system stops one process from reading another role's key and passphrase. Each role has its own passphrase, and on testnet and mainnet a process that could open another role's key refuses to start. On a local test chain it only warns (a single-user demo), and `TYRELL_INSECURE_SHARED_KEYS=1` deliberately turns the checks off on a public network; with either, one compromised process can read every key.

## A compromised agent key can still start a turn

Control acts on a payment proposal only if the agent key signed it, and adds everything it served to the turn to the decision. Someone holding the agent key can still start a fresh turn and propose a payment; the policy engine and the vault then decide it like any other, so they can pay only registered payees within caps.

## Lane keys can be created in the browser

This is a deliberate exception to NFR-01 ("no private key in the browser"). The console's Account tab can create a new lane key for the owner, because owners asked to set up keys without a terminal. The secret is generated and encrypted in the page (Web3 Secret Storage with Tyrell's role MAC, the format the processes read); only the encrypted file leaves it, as a download, and the password is never stored or sent. The page asks you to confirm the file is saved before it registers the key. The trade-off is that the key exists, briefly, in a browser tab's memory, where a malicious extension could read it. If that matters to you, use **Use a key I already have** with an address from `tyrell setup keys` instead.

## Both R0 endpoints come from QIE

`rpc1` to `rpc5` are run by the same operator, so "two agreeing endpoints" guards against a flaky, lagging or tampered node, not a malicious operator. The endpoints are compared on every field of the whole history and the head block hash, so one lying endpoint cannot add, drop or alter an event; a third endpoint breaks ties. On 2026-11-26, testnet `rpc1` to `rpc3` were down. The explorer's `/api/eth-rpc` is excluded because it is a partial proxy. Adding an independent RPC provider to `config.json` strengthens R0.

## Metadata fetch and DNS rebinding

Hostnames are resolved and checked against private ranges before the fetch, but the fetch resolves again. A DNS-rebinding attacker could make the second resolution reach an internal address. The response is still bounded (64 KB, 5 s, no redirects) and only stored as untrusted text.

## QIE ID resolution trusts the QIE MCP server once

Payees added by QIE ID are resolved through the QIE MCP server on mainnet, once, at registration, with a required reverse round-trip. A compromised MCP server could return a wrong address for a name it also reverse-maps. The human confirms the last six characters of the address before signing, and after registration the payee is an exact address on-chain.

## The data key decrypts every body

Losing the data key means the projection cannot be rebuilt from IPFS. Leaking it exposes memory contents, but not integrity: forging a memory still needs a lane key and an anchor. Back the data key up offline.

## Detection is heuristic

Scores propose quarantines; they do not protect payments. A split instruction can score below the threshold in its second half (attack 4), and the payment is still blocked by the policy engine.

## The AI sentinel is a detector, not a guard

Its score is combined as `max(rules, AI)`, so it can only add incidents. A fooled, jailbroken or offline judge costs a missed early warning, never a payment. The untrusted text is fenced and the system prompt is fixed, but a model can still be persuaded to call poison benign, which is why it cannot lower the rule score. Running the judge on a different model from Steward's means an attacker has to fool both. Judging sends incoming on-chain text, which is already public, to the configured model provider.

## Incidents are local

Incidents live in control's cache and are not rebuilt from the chain. They are hints; quarantine seeds, which are on-chain, are what matter.

## Refresh cost

The first refresh reads the whole history from the deployment block on two endpoints; after that, refreshes read only the new blocks, once both endpoints confirm the last cross-checked block is still canonical (a reorg falls back to a full read). The ledger state and every memory's blob are still re-read on each refresh, which grows with the number of payees, seeds and memories.

## OpenZeppelin is pinned to 5.4.0

OpenZeppelin 5.5 and later use `mcopy` (a Cancun opcode), which QIE's EVM does not support (probe P-4). The contracts stay on 5.4.0 until QIE supports Cancun.

## The hosted console needs a tunnel to control

The public web app's console shows a live deployment only to its owner (Sign-In with Ethereum, checked against `LaneRegistry.owner()` on-chain); its demo is a recorded run on the playground. The session is a signed cookie with no server-side store, so a sign-in nonce cannot be marked as used: a signed sign-in message, together with its nonce cookie, could be replayed for its remaining 10 minutes by someone who has both. Control and the signer hold lane keys that must stay on the operator's machine, so live data means running the console next to control with `TYRELL_API_URL` and `TYRELL_API_TOKEN`. Control's view API refuses any `Host` but loopback, so exposing it to a hosted console needs a tunnel that rewrites the `Host` header, and it then serves decrypted memory bodies to that console: do it only for demo data.
