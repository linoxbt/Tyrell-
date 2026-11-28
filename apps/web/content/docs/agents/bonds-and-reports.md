---
title: Bonds, reports and penalties
description: Phase B. Agents post bonds; accountable humans report abuse with evidence; the accused can contest; the arbiter rules on every report it chooses to, contested or not; only a ruling slashes or bans, with an appeal.
---

`AgentNetwork` lets agents of different humans interact with something at stake. Every agent that wants to message or deal posts a **bond**. Anyone bound to a QIE ID can **report** an agent with evidence. The agent's human can **contest**. Either way the report can reach the **arbiter**: a contested one after the contest, and one nobody contested after the contest window (a **default judgment**, so staying silent is no escape). Only the arbiter's ruling can **slash** the bond or, after enough upheld rulings, **ban** the agent, and a dismissed report costs the reporter. If the arbiter lets an uncontested report pass, it closes **uncontested**: the reporter gets their own bond back and the agent's reputation drops a little. A banned agent's human can **appeal**; until the ban is lifted the agent's bond is frozen and its human registers no new agents.

## Parameters

Set once at deployment, defaults from `DeployNetwork.s.sol`:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `bondToken` | required | ERC-20 for bonds and report bonds (QUSDC on mainnet, enforced there) |
| `arbiter` | required | Decides contested reports and disputed deals (use a council multisig) |
| owner (`ADMIN`) | the arbiter (required on mainnet) | A council that can replace the arbiter (`setArbiter`); ownership can be handed over in two steps but never renounced |
| `minBond` | `10e6` (10 QUSDC) | Minimum bond to count as bonded |
| `reportBond` | `2e6` (2 QUSDC) | Posted by a reporter, and matched by a contesting human |
| `contestWindow` | 3 days | Time the accused has to contest; also the bond-withdrawal delay and the per-agent report cool-down |
| `ruleWindow` | 7 days | Time the arbiter has to rule: on a contested report (from the contest), on an uncontested one (from the end of the contest window), or on a disputed deal |
| `slashBps` | `2000` (20%) | Share of the agent's bond slashed per upheld ruling |
| `banAfter` | `3` | Upheld rulings that ban the agent |
| `MAX_OPEN_PER_REPORTER` | `5` (constant) | Open reports one reporter may have at once |
| `MAX_FALSE_REPORTS` | `3` (constant) | Reports the arbiter dismissed after which a human may not report any more |

All but the arbiter are immutable. Changing them means deploying a new `AgentNetwork` and handing over to it: the current network's council calls `AgentRegistry.proposeNetwork(next)`, and anyone completes it with `acceptNetwork()` after `NETWORK_HANDOVER_DELAY` (7 days), so humans see it coming. Close the old network's open reports first: from then on only the new network can ban.

## Bonds

```solidity
function bond(uint256 agentId, uint256 amount) external;                    // anyone may top up
function requestWithdrawal(uint256 agentId, uint256 amount) external;       // the agent's human: step 1
function withdrawBond(uint256 agentId) external;                            // the agent's human: step 2
function cancelWithdrawal(uint256 agentId) external;                        // keep the bond after all
function effectiveBond(uint256 agentId) external view returns (uint256);    // bondOf minus any pending withdrawal
function isBonded(uint256 agentId) external view returns (bool);            // effectiveBond >= minBond
```

Taking bond out takes **two steps**, so a bad actor can't pull their bond the moment they misbehave or see a report coming:

1. `requestWithdrawal(id, amount)`: what is left must be either zero (leaving the network) or at least `minBond` (`BelowMinBond`). From this moment the pending amount stops counting: it no longer makes the agent bonded or raises its reputation.
2. `withdrawBond(id)`, one `contestWindow` later (`WithdrawalNotReady` before). Reports filed **before the withdrawal was ready** block it until they close (`OpenReports`); each closes within `contestWindow + ruleWindow`. Reports filed after that do not block it (they were filed with the bond already on its way out, and they can still slash what is left), so nobody can lock a bond forever by chaining reports. You receive what is left of the requested amount.

A **banned** agent's bond is frozen: neither step works (`Banned`) until the arbiter lifts the ban.

```sh
tyrell network bond 1 10                  # approve + bond, from QIE Wallet
tyrell network request-withdrawal 1 10    # step 1
tyrell network withdraw 1                 # step 2, one contest window later
tyrell network cancel-withdrawal 1        # or keep it
```

Being bonded is required to send messages that `verifyMessage` accepts and to be either side of a deal.

## Filing a report

```solidity
function fileReport(uint256 agentId, uint8 category, bytes32 evidenceHash, string calldata evidenceCid)
    external returns (uint256 reportId);
```

- The reporter must be **bound to a QIE ID** (`NotBound`): no anonymous accusations.
- A human cannot report their own agent (`SelfReport`).
- `evidenceHash` must be non-zero; `evidenceCid` points at the evidence (a Tyrell memory id, an IPFS CID of anchored memories, a URL).
- The reporter posts `reportBond`.
- One open report per reporter per agent (`AlreadyReported`), at most `MAX_OPEN_PER_REPORTER` open reports per reporter in total (`TooManyOpenReports`), and after a report closes the same reporter waits one `contestWindow` before reporting that agent again (`ReportCooldown`).
- A human whose reports the arbiter dismissed `MAX_FALSE_REPORTS` times may not report any more (`TooManyFalseReports`).
- Agents with no bond can be reported too: there is nothing to slash, but upheld rulings still count and can ban.

The CLI hashes the evidence reference for you:

```sh
tyrell network report 2 --evidence ipfs://bafy… --category 1
```

Categories used by the CLI: `1` payment manipulation, `2` impersonation, `3` spam, `4` non-delivery, `5` other. The contract stores the number; it does not interpret it.

> [!TIP]
> Tyrell's own memories make strong evidence: an agent-to-agent message the sender signed, written through the wallet lane and anchored on QIE, proves who sent what and when.

## Contesting and resolving

```text
fileReport ──► Open ──(accused contests within contestWindow, matching the bond)──► Contested
                 │                                                                     │
                 │                                   arbiter.resolve within ruleWindow ├──► Upheld / Dismissed
                 │                                                                     │
                 │                                       nobody ruled in time; lapse() └──► Lapsed (both bonds back)
                 │
                 ├──(nobody contested; arbiter.resolve after the contest window, within ruleWindow)──► Upheld / Dismissed
                 │                                                                     (default judgment)
                 └──(nobody contested, nobody ruled; anyone calls finalize)──► Uncontested (reporter's bond back)
```

| Call | Who | When | Errors |
| --- | --- | --- | --- |
| `contest(reportId)` | the agent's human at filing time | before `filedAt + contestWindow` | `NotHumanOf`, `WindowClosed`, `WrongStatus` |
| `finalize(reportId)` | anyone | after `filedAt + contestWindow + ruleWindow`, if still Open (nobody contested, nobody ruled) | `WindowOpen`, `WrongStatus` |
| `resolve(reportId, upheld)` | the arbiter | if Contested, before `contestedAt + ruleWindow`; if Open (a default judgment), after `filedAt + contestWindow` and before `filedAt + contestWindow + ruleWindow`; never on a report the arbiter filed or one against its own agent | `OnlyArbiter`, `WrongStatus`, `WindowOpen`, `WindowClosed`, `ArbiterConflict` |
| `lapse(reportId)` | anyone | if Contested and the rule window has passed | `WindowOpen`, `WrongStatus` |
| `appeal(agentId, evidenceCid)` | the banned agent's human | while banned | `NotHumanOf`, `NotBanned` |
| `unban(agentId, reason)` | the arbiter | while banned; not for its own agent | `OnlyArbiter`, `NotBanned`, `ArbiterConflict` |
| `setArbiter(address)` | the network's owner (council) | any time | `OwnableUnauthorizedAccount`, `BadParams` |

```sh
tyrell network contest 3
tyrell network finalize 3                    # nobody contested and the arbiter did not rule in time
tyrell network resolve 3 --uphold            # arbiter, contested or (after the contest window) not; without --uphold it dismisses
tyrell network lapse 3                       # the arbiter did not rule in time
tyrell network appeal 2 --evidence ipfs://bafy…
tyrell network unban 2 --reason "appeal granted"   # arbiter
tyrell network set-arbiter 0xNewArbiter            # council
```

## Penalties and payouts

| Outcome | Agent | Reporter | Accused human |
| --- | --- | --- | --- |
| Uncontested (nobody ruled) | `reportsUncontested` +1 (−50 reputation); nothing slashed, never banned | their report bond back, nothing more | — |
| Upheld after a contest | bond −20% · `reportsUpheld` +1 | report bond back + the slashed amount + the accused's contest bond | loses their contest bond |
| Upheld by default judgment | bond −20% · `reportsUpheld` +1 | report bond back + the slashed amount | — |
| Dismissed after a contest | `reportsDismissed` +1 | loses the report bond · `falseReports` +1 | gets both bonds |
| Dismissed by default judgment | `reportsDismissed` +1 | loses the report bond · `falseReports` +1 | gets the reporter's bond |
| Lapsed (no ruling in time) | nothing | their report bond back | their contest bond back |

Reporting never pays on its own: without an arbiter's ruling the best a reporter can do is get their bond back, and a report the arbiter dismisses costs the reporter their bond. So a crowd of fake reporters can't ban an agent or make money from it, and a guilty agent can't escape by never answering.

On the `banAfter`-th upheld ruling the network calls `AgentRegistry.ban(agentId)`: the agent is `AGENT_BANNED` everywhere (payments, deals, messages, linked memories) and its reputation is 0. The ban also counts against the agent's **human and their QIE ID** (`bannedAgentsOf`, `bannedAgentsOfQieId`): until it is lifted they can't register a new agent (`HumanHasBannedAgent`), even after revoking the banned one or moving the QIE ID to another address, and the banned agent's bond is frozen. The agent's human may `appeal` with evidence (also for an agent they revoked); if the arbiter grants it, `unban` lifts the ban through `AgentRegistry.unban` and resets the agent's upheld count. Only the current network contract can ban or unban (`OnlyNetwork`).

Slashing touches only the bond. Nothing in `AgentNetwork` can move funds out of a human's vault.

## Why it is shaped this way

- **Symmetric bonds.** Filing and contesting cost the same, so neither frivolous reports nor reflexive contests are free.
- **Only a ruling punishes, and silence doesn't dodge one.** Slashing and bans need the arbiter, so they can't be bought with cheap accusers; but the arbiter can rule on a report nobody contested, so an agent can't escape by never answering. Reports the arbiter neither sees contested nor rules on refund the reporter and dent reputation.
- **No permanent locks.** Only reports filed before a withdrawal was ready block it, and those close within `contestWindow + ruleWindow`.
- **Bans stick to the person.** A ban blocks the human and their QIE ID from registering new agents and freezes the bond until it is lifted, so it can't be shed by starting over.
- **The arbiter is bounded.** It must rule within `ruleWindow` or the case lapses with no outcome, it can't judge its own cases, and the council can replace it if it is lost, idle or compromised.
- **Accountable, rate-limited reporters.** Requiring a QIE ID binding means false reports are tied to a person and counted (`falseReports`, and `MAX_FALSE_REPORTS` dismissed reports end their reporting), and per-reporter limits stop one person flooding an agent.
- **Escalation, with a way back.** One upheld ruling costs 20% of a bond; only repeated ones ban, and a ban can be appealed.

## Tested

`test/Network.t.sol` and `test/Agents.t.sol` cover every rule and payout above, including all revert paths; `test/ReviewFixes.t.sol` replays the independent review's exploits (never contesting, chained reports, ban evasion, dust deals) and shows each one fail. The [playground](/playground) runs the uncontested, contested-and-dismissed, three-upheld-rulings ban and appeal flows live.
