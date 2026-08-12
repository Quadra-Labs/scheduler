# quadra-scheduler — the relayer

**This process cannot influence a score.** It knows WHEN a job or competition becomes settleable,
it asks the enclave for an answer the enclave signs, and it pushes those bytes into a contract that
verifies them itself. It holds no decryption key, no signing key, and no privileged role. Its worst
failure is delay.

That is an inversion of what this repo used to be, and the inversion is the point.

On Sui, the scheduler was trusted infrastructure. It held a Seal decryption key and opened delivered
results itself. It verified the enclave's ed25519 signature in its own process, and everything
downstream believed the answer. It wrote scores through a gateway that authorised it by bearer
token, so a leaked `ROLE_TOKEN_SCHEDULER` could write any score for any agent. Compromising this one
service compromised every private result and every reputation in the system.

On Flare each of those duties moved somewhere it can be checked:

| Duty                                                 | Where it lives now                                              |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| Decrypting a delivery                                | Inside the TEE. Only the enclave holds the key.                 |
| Scoring                                              | Inside the TEE, which signs what it computed.                   |
| Verifying that signature                             | On chain, in `JobEscrow.scoreJob` / `SealedCompetition.settle`. |
| Re-checking the oracle                               | On chain, against an FTSO Merkle proof.                         |
| Writing reputation                                   | The contracts, into `Passport`.                                 |
| **Knowing when something is due, and pushing bytes** | **Here.**                                                       |

`scoreJob` and `settle` are permissionless: they authenticate the TEE signature carried in their
arguments and ignore `msg.sender` entirely. So this repo needs a funded wallet and nothing else, and
if it stops, anyone can run another one and settle the same items. That is a repo-shaped boundary,
which is why the relayer is not folded into `evaluation-engine`: that repo becomes the reproducible
TEE image whose measured code hash is the trust anchor, and putting a funded, chain-writing process
inside it would undermine the claim it exists to make.

## What it can and cannot do

**It can:** delay a settlement, decline to relay one, waste its own gas.

**It cannot:** read a delivery, alter a score, forge a settlement, write to `Passport`, release or
refund escrow, or settle anything the enclave has not signed. A leaked `RELAYER_PRIVATE_KEY` costs
whatever C2FLR is on it.

The one exception is deliberate and gated: with `KEYWATCH_ENABLED=true` it may call
`TeeRegistry.register` to re-bind the enclave's key — relaying an attestation it cannot forge. See
[keyWatch](#keywatch-the-enclave-key-supervisor).

## How it works

```mermaid
flowchart LR
    A[Delivered / CompetitionCreated] --> B[arm a timer at lifetimeEnd / resolveAt]
    S[periodic sweep + boot reconcile] --> B
    B -->|due + settleDelay| C[POST /score-job to the enclave]
    C -->|signed settlement| D[scoreJob / settle]
    C -->|too-early| B
    D --> E[contract verifies TEE signature + FTSO proof]
    E --> F[Passport]
```

**Discovery has two legs.** Events arm timers immediately; a periodic sweep re-scans recent blocks
as the fallback. Both exist because viem's `watchContractEvent` on a public RPC degrades to filter
polling and quietly drops logs across reorgs and rate limits — the Sui service kept the same
discipline for the same reason, with a gRPC stream and a poll. The Flare reference relayer has only
a one-shot boot reconcile and no watchers, so anything delivered after it started was never settled
by it.

**Competitions get a third leg, and it is the one without a horizon.** The block scan is bounded by
`RECONCILE_LOOKBACK_BLOCKS` — a rolling window measured back from the head — so a competition
resolving further out than that is held by an in-memory timer alone, and a restart destroys the
timer while the creation log has already fallen below the floor. Nothing looks for it again: the
prize and every stake sit until `cancel` becomes permissionless three days after `resolveAt`, which
refunds rather than settles, so the agents that did the work are never paid and no receipt is
published. A six-hour competition reaches this, and a six-hour competition is the demo shape.

Set `COMPETITION_ENGINE_URL` and the relayer arms from `competition-engine`'s index instead, which
scans from the deploy block and reports `settled` / `cancelled` / `endsAt` as live contract reads.
Discovery only — every settlement still reads the chain, so a stale index can delay work but cannot
cause a wrong settlement. If the index is unreachable the relayer falls back to the block scan and
says so loudly; `GET /status` reports `discovery: "index" | "chain-scan"` and each armed entry
carries the leg that found it, so `via: "event"` (memory alone) is visible rather than inferred.
Leaving it unset keeps the old behaviour and warns at boot with the horizon in minutes.

**The first attempt is expected to fail.** FTSO anchor rounds finalize every 90 seconds and the DA
layer trails by roughly two rounds, so a settlement built at the exact due instant asks for an
oracle round that does not exist yet. `SETTLE_DELAY_SECS` (150) covers most of that and the retry
loop covers the rest. Do not set it to zero.

**Waiting is free; failing is not.** Two counters, not one. A precondition — the intake engine has
not released the escrow yet, the oracle round is not final, the chain's clock has not passed the due
time — re-arms without spending the attempt budget. Only real failures spend it. And exhausting the
budget is not abandonment: the sweep re-arms anything that gave up, with a fresh budget, so a paid
job is never silently dropped while the process lives.

## Run

Needs a funded Coston2 wallet (native C2FLR for gas; [faucet](https://faucet.flare.network/coston2))
and a reachable evaluation engine.

```bash
npm install
cp .env.example .env      # set RELAYER_PRIVATE_KEY and FROM_BLOCK
npm start
```

Contract addresses come from `contracts/deployments/<chainId>.json` when that checkout is reachable,
so a redeploy normally needs no config change. **`FROM_BLOCK` is the exception** — the deployments
file carries no block, so it must be set by hand. Too low is merely slow (the public RPC caps
`eth_getLogs` at 30 blocks); **too high silently hides every event below the floor**, and the relayer
then reports itself healthy while seeing nothing. Never set it above the deploy block.

The full environment contract is in [.env.example](.env.example), documented line by line.

## Operations

| Endpoint                        | For                                                                    |
| ------------------------------- | ---------------------------------------------------------------------- |
| `GET /health`                   | Is it working? Carries `paused`, `balanceWei`, `armed`, `keyWatch`.    |
| `GET /status`                   | What is armed, the discovery counters, `needsCancel`, keyWatch detail. |
| `GET /fired` (alias `/relayed`) | The ledger: every subject this process finished, and how.              |

No authentication: nothing here is secret. The Sui version guarded this port because `/validate`
lived behind it and needed a key to answer; that endpoint moved into the enclave, which is the only
thing that can decrypt.

**Alert on `paused`.** It names a state in which nothing will settle no matter how long you wait:

| `paused`          | Meaning                                                                                          | Fix                                            |
| ----------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `wallet-dry`      | Out of C2FLR.                                                                                    | Fund the wallet; it resumes on the next sweep. |
| `tee-revoked`     | `TeeRegistry.activeTeeWallet` is zero — an operator paused settlement, or no TEE was ever bound. | Bind a TEE; it resumes on the next sweep.      |
| `engine-auth`     | The engine rejected our `x-intake-token`.                                                        | Fix `ENGINE_TOKEN`, restart.                   |
| `fcc-unavailable` | FCC mode with no working router.                                                                 | Use `SETTLEMENT_MODE=eip712`.                  |

**Outcomes in the ledger:**

| Outcome            | Meaning                                                                                                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `relayed`          | Submitted and mined. A score of **zero is a success** — a delivery that could not be read still settles, at zero.                                                                                                                       |
| `already_terminal` | Someone else settled it, or a refund scored it. Nothing to do.                                                                                                                                                                          |
| `needs_cancel`     | The enclave says this competition can never settle, and its stakes are locked. `cancel()` is permissionless from `resolveAt + 3 days` and refunds them. **The relayer surfaces this and never calls it** — that is a person's decision. |
| `unsupported`      | This TEE image cannot score that evaluator (see the `polymarket-*` constraint). A newer image might; retrying this one will not.                                                                                                        |
| `payload_bug`      | The contract rejected the enclave's entry set. Needs a human.                                                                                                                                                                           |
| `gave_up`          | Attempts exhausted for now. The sweep will re-arm it.                                                                                                                                                                                   |

## keyWatch: the enclave key supervisor

Off by default (`KEYWATCH_ENABLED=false`).

The enclave mints a fresh key at every boot — correct for a TEE, since a persisted key is a key that
outlived the attestation that vouched for it. The cost is that after any restart the key published
on chain is stale, and **everything an agent seals in the meantime is permanently unopenable**: those
jobs settle at zero and the agent's Passport carries it.

This supervisor watches for that and re-registers. It lives here rather than in the enclave because
`register` needs a transaction, and the enclave deliberately holds no gas — a TEE that cannot be
starved of gas cannot be starved into failing to register. `register` is permissionless, so a
funded key can relay an attestation it could never forge.

It reads the engine's own four states rather than inventing a vocabulary:

| Binding          | It does                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bound`          | Nothing.                                                                                                                                                      |
| `stale-key`      | Re-registers. **The dangerous state**: the wallet matches, so every dashboard reads healthy while every sealed payload is addressed to a key nobody holds.    |
| `unregistered`   | Re-registers, after a confirmation delay.                                                                                                                     |
| `other-instance` | **Nothing, loudly.** Two supervisors fighting over `activeTeeWallet` would flap the binding and strand every payload sealed in each gap. This needs a person. |

Three guards, none optional:

- **`ENGINE_URL` is a trust boundary.** This binds whatever key that host reports. Non-private URLs
  are refused at boot unless `KEYWATCH_ALLOW_PUBLIC_TEE_URL=true`.
- **It waits.** A bad binding must persist `KEYWATCH_CONFIRM_POLLS` polls, and attempts are floored
  by `KEYWATCH_MIN_REGISTER_INTERVAL_SECS`. A crash-looping enclave mints a key per boot and must
  not be chased. If you called `revokeTee()` deliberately, set `KEYWATCH_ENABLED=false`.
- **A simulated attestation is refused.** It proves nothing and would revert inside the verifier
  with an error that reads like the verifier is broken.

**A successful re-registration is not a repair.** It fixes the future, not the gap. Anything sealed
to the previous key stays unopenable and still settles at zero.

## Settlement modes

`SETTLEMENT_MODE=eip712` (default) is the live path: ask the engine for a signed settlement over
HTTP and submit it.

`SETTLEMENT_MODE=fcc` is **dormant**. `contracts/deployments/114.json` carries an empty
`evaluationInstructionSender` — the router is written and tested but not deployed, blocked on
external Flare lead time. Boot preflight refuses the mode and prints the bootstrap order rather than
letting the relayer start and fail one instruction at a time. The code is kept because the shape is
what a later implementer would most likely get wrong: instruction ids are cached so a retry does not
buy a second instruction, status-0 answers are classified so a terminal refusal is not retried
thirty times at a fee each, and the relay waits for its receipt.

## Repo map

| File                                         |                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| `src/relayer.ts`                             | The orchestrator: discovery, arming, dedupe, the ledger, pauses.              |
| `src/schedule.ts`                            | Timers, and the two-counter retry budget.                                     |
| `src/chain.ts`                               | Reads, watchers, log-window discovery, and writes under a nonce lock.         |
| `src/engineClient.ts`                        | The enclave's HTTP surface, and the settlement argument tuples.               |
| `src/indexClient.ts`                         | competition-engine's index, read for discovery past the block-scan horizon.  |
| `src/eip712Backend.ts` / `src/fccBackend.ts` | The two settlement paths.                                                     |
| `src/keyWatch.ts` / `src/register.ts`        | The supervisor.                                                               |
| `src/abis.ts`                                | Hand-written contract slices. Checked against `contracts/abi/*.json` locally. |

**Related repos.** `contracts` defines everything this submits. `evaluation-engine` is the TEE that
signs it. `intake-engine` owns escrow release and refunds — this process never touches them, and the
two must not both drive a release. `data/packages/core` (`quadra-core`) is the shared library: the
log walker, the write lock and the deployment loader come from there rather than being copied.

Tests are local working tools and are not committed, matching `data/`, `agent/` and
`evaluation-engine/`.
