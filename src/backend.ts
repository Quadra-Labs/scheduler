/**
 * backend.ts — what a settlement path is, independent of how it gets its answer.
 *
 * Two paths exist and exactly one may be armed at a time (`SETTLEMENT_MODE`). They differ only in
 * where the enclave's signed answer comes from:
 *
 *   eip712 — ask the engine over HTTP for a settlement it has already signed, and submit it.
 *            The live path: it works today against the deployed contracts.
 *   fcc    — pay for an on-chain instruction, poll a proxy for the enclave's signed ActionResult,
 *            and relay that. Dormant: the EvaluationInstructionSender is not deployed.
 *
 * Everything else — deciding WHEN, discovering what exists, deduping, the ledger, the HTTP surface
 * — is the orchestrator's and is shared. That split is deliberate: the Flare reference implements
 * the two paths as two whole processes (`keeper.ts` and `fcc/relayer.ts`), which is why its FCC
 * half silently lacks the event watchers, the retried reconcile and the dedupe its sibling has.
 * Here a fix to any of those lands once.
 *
 * `AttemptResult` carries the CLASSIFICATION rather than a boolean, so the retry policy and the
 * outcome taxonomy live in one place instead of being re-derived per backend from an `ok` flag.
 */

import type { Hex } from 'viem';

/** Terminal outcomes, as recorded in the ledger and reported at `/fired`. */
export type Outcome =
    /** Submitted and mined. The only success. */
    | 'relayed'
    /** Already scored, settled, cancelled or refunded. Success-shaped: the work is done. */
    | 'already_terminal'
    /** The enclave says this can never settle. For a competition, `cancel()` is the remedy. */
    | 'needs_cancel'
    /** This image cannot score that evaluator. A newer one might; retrying this one will not. */
    | 'unsupported'
    /** The engine's payload was rejected by the contract's own consistency checks. Needs a human. */
    | 'payload_bug'
    /** Attempts exhausted for now. NOT abandonment: the periodic sweep re-arms it. */
    | 'gave_up'
    /** Settlement is globally impossible right now (TEE revoked, wallet dry, engine auth wrong). */
    | 'paused'
    // --- fcc only ---
    /** The enclave answered status 0: it could not produce a result. */
    | 'instruction_failed'
    /** The proxy never answered within the result timeout. */
    | 'no_result'
    /** The relay transaction reverted on chain. */
    | 'relay_reverted';

/**
 * What one attempt achieved.
 *
 * `retry: 'precondition'` is the one that must not be collapsed into 'attempt': it means nothing
 * is wrong and waiting is correct, and spending an attempt budget on it abandons working jobs.
 */
export type AttemptResult =
    | {
          readonly done: true;
          readonly outcome: Outcome;
          readonly txHash?: Hex;
          readonly reason?: string;
      }
    | {
          readonly done: false;
          readonly retry: 'precondition' | 'attempt';
          readonly reason: string;
      };

/** A global condition that makes every settlement impossible until an operator or funding fixes it. */
export type PauseReason = 'tee-revoked' | 'wallet-dry' | 'engine-auth' | 'fcc-unavailable';

export interface SettlementBackend {
    readonly mode: 'eip712' | 'fcc';
    /**
     * Boot checks specific to this path. Throws with a message that names the fix, because the
     * failure modes here (an unset extension id, an undeployed router) present downstream as
     * generic reverts nobody can trace back.
     */
    readonly preflight: () => Promise<void>;
    readonly scoreJob: (jobId: Hex) => Promise<AttemptResult>;
    readonly settleCompetition: (competitionId: Hex) => Promise<AttemptResult>;
}

/**
 * Contract errors that mean the work is already done.
 *
 * `AlreadyScored` covers a case worth stating: an UNDELIVERED job that was refunded has already had
 * its zero written by `refundNotDelivered`, so it reads as scored forever. That is a finished job,
 * not a failure. A DELIVERED job that was refunded does not reach here at all — it stays scorable
 * on purpose, so its real verdict can still land. See BUGS.md 42.
 */
export const TERMINAL_ERRORS = new Set([
    'AlreadyScored',
    'AlreadySettled',
    'AlreadyCancelled',
    'AlreadyReleased',
    'NoJob',
    'NoCompetition',
]);

/** Contract errors that mean "not yet", and must not spend the attempt budget. */
export const PRECONDITION_ERRORS = new Set(['TooEarly', 'NotReleased', 'NotDelivered']);

/**
 * Contract errors that mean the settlement payload itself is inconsistent with chain state.
 *
 * Never retryable with the same bytes and never silently dropped: each one says the enclave built
 * an entry set the contract refuses, which is a bug in something that must be trustworthy.
 */
export const PAYLOAD_ERRORS = new Set([
    'NoSubmission',
    'EntryNotJoined',
    'DuplicateEntry',
    'TooManyEntries',
    'TooManyProofs',
    'BadScore',
]);

/**
 * Contract errors that mean the settlement is stale rather than wrong.
 *
 * A fresh settlement fixes all three, so the next attempt re-asks the engine instead of
 * resubmitting the same bytes. `StaleVotingRound` fires when more than `MAX_ROUND_DRIFT` (40
 * rounds, about an hour) passed between building the proof and submitting it;
 * `BadTeeSignature` most often means the enclave's key was rotated underneath us, which is
 * exactly what keyWatch exists to notice.
 */
export const STALE_ERRORS = new Set(['BadTeeSignature', 'BadReceipt', 'StaleVotingRound']);
