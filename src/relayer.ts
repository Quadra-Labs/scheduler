/**
 * relayer.ts — the liveness tier: what is due, and has it been dealt with.
 *
 * This is the part of the old scheduler that survives in spirit. It knows when a job or competition
 * becomes settleable, it makes sure something asks the enclave, and it keeps a record an operator
 * can read. What it no longer does is decrypt, verify or decide a score — those moved into the TEE
 * and onto the chain, which is why this file holds no key material and its worst failure is delay.
 *
 * DISCOVERY HAS TWO LEGS, and that is inherited from the Sui service rather than the Flare
 * reference. The Sui scheduler watched a gRPC stream AND polled, because the push mechanism was not
 * reliable enough alone; its README says so. The same is true here for a different reason: viem's
 * `watchContractEvent` on a public RPC degrades to filter polling and quietly drops logs across
 * reorgs and rate limits. So events arm timers immediately, and a periodic sweep re-scans recent
 * blocks as the fallback. The Flare relayer has only a one-shot boot reconcile and no watchers at
 * all, which means anything delivered after it started was never settled by it.
 *
 * NOTHING IS EVER ARMED TWICE. Three legs can discover the same subject — an event, the boot
 * reconcile, the sweep — and under FCC a duplicate arming is not merely wasteful but pays a second
 * instruction fee. `#armed` (a timer exists) and `#inflight` (an attempt is executing) are checked
 * before any arming, and the ledger is checked before that, so a finished subject is a Map lookup
 * rather than an RPC call.
 *
 * GIVING UP IS NOT ABANDONMENT. When an item exhausts its attempts the sweep re-arms it with a
 * fresh budget. The bound exists to stop one broken subject monopolising the wallet, not to drop
 * paid work — the Flare reference gives up permanently and logs one line, which is how a paid,
 * delivered job disappears in a way indistinguishable from success.
 */

import { keccak256, toHex, type Address, type Hex } from 'viem';
import type { AttemptResult, Outcome, PauseReason, SettlementBackend } from './backend.js';
import { CANCEL_WINDOW_SECS } from './abis.js';
import type { CompetitionState, JobState, RelayerChain } from './chain.js';
import type { CompetitionIndexClient } from './indexClient.js';
import { makeScheduler, type Armed, type Verdict } from './schedule.js';

/**
 * Jobs whose evaluator is the literal `scoreless` are paid on delivery and never scored.
 *
 * THE THIRD COPY OF THIS CONSTANT. `intake-engine/src/engine.ts` releases such jobs without asking
 * the enclave, and `evaluation-engine/src/engine.ts` refuses them as `terminal`. Arming one here
 * would mean requesting a settlement that can never exist, on a schedule, forever. The three must
 * agree; they are checked against each other in `test/unit.ts`.
 */
export const SCORELESS_EVALUATOR_ID = 'scoreless';
export const SCORELESS_CATEGORY: Hex = keccak256(toHex(SCORELESS_EVALUATOR_ID));

export type SubjectKind = 'job' | 'competition';

export interface RelayedRecord {
    readonly subjectId: Hex;
    readonly kind: SubjectKind;
    /** Unix seconds the subject became due on chain. */
    readonly dueAt: number;
    readonly firedAt: number;
    readonly outcome: Outcome;
    readonly attempts: number;
    readonly txHash?: Hex | undefined;
    readonly reason?: string | undefined;
    /** For `needs_cancel`: when `cancel()` becomes permissionless. Surfaced, never acted on. */
    readonly cancelAt?: number | undefined;
}

/**
 * Outcomes the sweep will re-arm.
 *
 * Everything else is either finished (`relayed`, `already_terminal`) or needs a person
 * (`needs_cancel`, `unsupported`, `payload_bug`). `paused` is absent because a pause is global: the
 * sweep skips wholesale while one is in force, and clears the affected records when it lifts.
 */
const RETRYABLE_OUTCOMES = new Set<Outcome>([
    'gave_up',
    'no_result',
    'instruction_failed',
    'relay_reverted',
]);

export interface RelayerDeps {
    readonly chain: RelayerChain;
    readonly backend: SettlementBackend;
    /**
     * The competition index, used for DISCOVERY only — never for settlement, which always reads the
     * chain. Absent means competitions are found by the bounded chain scan alone, which is the
     * behaviour this process had before and carries the horizon BUGS.md 43 describes.
     */
    readonly competitionIndex?: CompetitionIndexClient;
    readonly settleDelaySecs: number;
    readonly settleRetrySecs: number;
    readonly settleMaxAttempts: number;
    readonly reconcileLookbackBlocks: bigint;
    readonly reconcileIntervalSecs: number;
    /** Ledger cap. Old enough entries are evicted FIFO; nothing under an hour old ever is. */
    readonly ledgerCap?: number;
    readonly log?: (line: string) => void;
}

export interface RelayerStatus {
    readonly mode: 'eip712' | 'fcc';
    readonly paused: PauseReason | undefined;
    readonly armed: readonly {
        readonly subjectId: Hex;
        readonly kind: SubjectKind;
        readonly dueAt: number;
        readonly attempts: number;
        readonly waits: number;
        /**
         * How this subject was found. `event` means an in-memory timer is the ONLY thing holding
         * it — the state a restart destroys — so it is worth being able to see rather than infer.
         */
        readonly via: 'event' | 'sweep' | 'reconcile';
    }[];
    readonly relayed: readonly RelayedRecord[];
    readonly counters: {
        readonly event: number;
        readonly sweep: number;
        readonly reconcile: number;
        readonly relayed: number;
        readonly gaveUp: number;
        /** Successful reads of the competition index, as opposed to chain-scan passes. */
        readonly indexSweep: number;
    };
    readonly lastReconcileAt: number | undefined;
    /**
     * Whether competitions are currently discovered from the index or by the bounded chain scan.
     * `chain-scan` means the horizon is in force, whether by configuration or by an outage.
     */
    readonly discovery: 'index' | 'chain-scan';
    /** When the index last answered. Undefined if it never has. */
    readonly lastIndexSyncAt: number | undefined;
    readonly needsCancel: readonly RelayedRecord[];
}

export interface RunningRelayer {
    readonly start: () => Promise<void>;
    readonly stop: () => void;
    readonly status: () => RelayerStatus;
    /** For the health endpoint and for the sweep's own funding check. */
    readonly pause: (reason: PauseReason | undefined) => void;
}

const nowSecs = (): number => Math.floor(Date.now() / 1000);
const DEFAULT_LEDGER_CAP = 1000;
const LEDGER_MIN_AGE_SECS = 3600;

export function makeRelayer(deps: RelayerDeps): RunningRelayer {
    const log = deps.log ?? ((line: string) => console.log(line));
    const ledgerCap = deps.ledgerCap ?? DEFAULT_LEDGER_CAP;

    const scheduler = makeScheduler({
        settleDelaySecs: deps.settleDelaySecs,
        retryIntervalSecs: deps.settleRetrySecs,
        maxAttempts: deps.settleMaxAttempts,
        log,
    });

    const armed = new Map<
        Hex,
        { kind: SubjectKind; handle: Armed; via: 'event' | 'sweep' | 'reconcile' }
    >();
    const inflight = new Set<Hex>();
    const ledger = new Map<Hex, RelayedRecord>();
    const counters = { event: 0, sweep: 0, reconcile: 0, relayed: 0, gaveUp: 0, indexSweep: 0 };

    let paused: PauseReason | undefined;
    let lastReconcileAt: number | undefined;
    let lastIndexSyncAt: number | undefined;
    let sweepTimer: ReturnType<typeof setInterval> | undefined;
    let unwatch: (() => void)[] = [];
    let stopped = false;

    function record(
        subjectId: Hex,
        kind: SubjectKind,
        dueAt: number,
        outcome: Outcome,
        extra: {
            attempts?: number | undefined;
            txHash?: Hex | undefined;
            reason?: string | undefined;
            cancelAt?: number | undefined;
        } = {},
    ): void {
        ledger.set(subjectId, {
            subjectId,
            kind,
            dueAt,
            firedAt: nowSecs(),
            outcome,
            attempts: extra.attempts ?? 0,
            txHash: extra.txHash,
            reason: extra.reason,
            cancelAt: extra.cancelAt,
        });
        if (outcome === 'relayed') counters.relayed += 1;
        if (outcome === 'gave_up') counters.gaveUp += 1;

        // Bounded, unlike the Sui `#fired` Map, which grew for the process lifetime. Evicting only
        // entries older than an hour keeps the recent history — the part an operator is actually
        // looking at — intact under a burst.
        if (ledger.size > ledgerCap) {
            const cutoff = nowSecs() - LEDGER_MIN_AGE_SECS;
            for (const [id, rec] of ledger) {
                if (ledger.size <= ledgerCap) break;
                if (rec.firedAt < cutoff) ledger.delete(id);
            }
        }
    }

    /** True when this subject is already handled, or being handled right now. */
    function isBusyOrDone(subjectId: Hex): boolean {
        if (armed.has(subjectId) || inflight.has(subjectId)) return true;
        const rec = ledger.get(subjectId);
        return rec !== undefined && !RETRYABLE_OUTCOMES.has(rec.outcome);
    }

    /**
     * Run one attempt for a subject, with the chain pre-read that makes a mistake cost a read
     * rather than gas.
     *
     * Every attempt re-reads the subject's state first. That is not redundant with the guards in
     * the contract: it is what turns "somebody else already relayed this" and "the buyer refunded
     * it while our timer was pending" into a cheap no-op instead of a reverted transaction, and it
     * is the reason a second relayer running alongside this one costs nothing.
     */
    async function attempt(
        subjectId: Hex,
        kind: SubjectKind,
        dueAt: number,
        handle: () => Armed | undefined,
    ): Promise<Verdict> {
        if (paused !== undefined) {
            return { done: false, spend: false, reason: `paused: ${paused}` };
        }
        if (inflight.has(subjectId)) {
            // Another leg is mid-attempt on this subject. Waiting is free and correct.
            return { done: false, spend: false, reason: 'an attempt is already in flight' };
        }
        inflight.add(subjectId);
        try {
            const pre = await precheck(subjectId, kind);
            if (pre !== undefined) {
                finish(subjectId, kind, dueAt, pre, handle()?.attempts ?? 0);
                return { done: true };
            }

            const result =
                kind === 'job'
                    ? await deps.backend.scoreJob(subjectId)
                    : await deps.backend.settleCompetition(subjectId);

            if (result.done) {
                finish(subjectId, kind, dueAt, result, handle()?.attempts ?? 0);
                return { done: true };
            }
            return {
                done: false,
                spend: result.retry === 'attempt',
                reason: result.reason,
            };
        } finally {
            inflight.delete(subjectId);
        }
    }

    /** The chain pre-read. Returns a terminal result when there is nothing left to do. */
    async function precheck(
        subjectId: Hex,
        kind: SubjectKind,
    ): Promise<Extract<AttemptResult, { done: true }> | undefined> {
        if (kind === 'job') {
            const job: JobState = await deps.chain.getJob(subjectId);
            if (job.user === '0x0000000000000000000000000000000000000000') {
                return { done: true, outcome: 'payload_bug', reason: 'no such job on chain' };
            }
            if (job.scored) {
                return { done: true, outcome: 'already_terminal', reason: 'already scored' };
            }
            if (job.category.toLowerCase() === SCORELESS_CATEGORY.toLowerCase()) {
                return {
                    done: true,
                    outcome: 'already_terminal',
                    reason: 'scoreless job: paid on delivery, never scored',
                };
            }
            return undefined;
        }

        const comp: CompetitionState = await deps.chain.getCompetition(subjectId);
        if (!comp.exists) {
            return { done: true, outcome: 'payload_bug', reason: 'no such competition on chain' };
        }
        if (comp.settled) {
            return { done: true, outcome: 'already_terminal', reason: 'already settled' };
        }
        if (comp.cancelled) {
            return { done: true, outcome: 'already_terminal', reason: 'cancelled' };
        }
        return undefined;
    }

    /** Apply a terminal result: record it, drop the timer, and raise a global pause if needed. */
    function finish(
        subjectId: Hex,
        kind: SubjectKind,
        dueAt: number,
        result: Extract<AttemptResult, { done: true }>,
        attempts: number,
    ): void {
        const entry = armed.get(subjectId);
        entry?.handle.cancel();
        armed.delete(subjectId);

        if (result.outcome === 'paused') {
            const reason: PauseReason = result.reason?.includes('gas')
                ? 'wallet-dry'
                : result.reason?.includes('token')
                  ? 'engine-auth'
                  : 'tee-revoked';
            setPaused(reason, result.reason ?? reason);
            // Recorded as gave_up rather than paused so the sweep re-arms it once the pause lifts:
            // the subject itself was never the problem.
            record(subjectId, kind, dueAt, 'gave_up', { attempts, reason: result.reason });
            return;
        }

        const extra: NonNullable<Parameters<typeof record>[4]> = {
            attempts,
            reason: result.reason,
            txHash: result.txHash,
        };
        if (result.outcome === 'needs_cancel') {
            const cancelAt = dueAt + CANCEL_WINDOW_SECS;
            extra.cancelAt = cancelAt;
            log(
                `[relayer] competition ${subjectId} cannot settle (${result.reason ?? 'no reason given'}). ` +
                    `cancel() becomes permissionless at ${new Date(cancelAt * 1000).toISOString()} and refunds the stakes. ` +
                    'This relayer will not call it: that is a decision for a person.',
            );
        }
        if (result.outcome === 'payload_bug' || result.outcome === 'unsupported') {
            log(`[relayer] ${kind} ${subjectId}: ${result.outcome} — ${result.reason ?? ''}`);
        }
        record(subjectId, kind, dueAt, result.outcome, extra);
    }

    function setPaused(reason: PauseReason, detail: string): void {
        if (paused === reason) return;
        paused = reason;
        log(`[relayer] PAUSED (${reason}): ${detail}. Nothing will be relayed until this clears.`);
    }

    /** Arm a subject, unless some other leg already has it or it is already finished. */
    function arm(
        subjectId: Hex,
        kind: SubjectKind,
        dueAt: number,
        via: 'event' | 'sweep' | 'reconcile',
    ): void {
        if (stopped || isBusyOrDone(subjectId)) return;
        counters[via] += 1;

        // A re-arm after a give-up starts clean: the previous record is what told the sweep to pick
        // it up, and leaving it would make the subject look finished to the next pass.
        ledger.delete(subjectId);

        const label = `${kind} ${subjectId}`;
        const handle = scheduler.arm(
            dueAt,
            label,
            () => attempt(subjectId, kind, dueAt, () => armed.get(subjectId)?.handle),
            (attempts, lastReason) => {
                armed.delete(subjectId);
                record(subjectId, kind, dueAt, 'gave_up', { attempts, reason: lastReason });
            },
        );
        armed.set(subjectId, { kind, handle, via });
    }

    /** Cancel a job's armed timer and record it as work somebody else finished. */
    function finishJob(jobId: Hex, reason: string): void {
        const entry = armed.get(jobId);
        if (entry === undefined) return;
        entry.handle.cancel();
        armed.delete(jobId);
        record(jobId, 'job', entry.handle.dueAt, 'already_terminal', { reason });
    }

    /**
     * Arm every unsettled competition the INDEX knows about, rather than only those whose creation
     * log is still inside the rolling lookback.
     *
     * This is the discovery leg that has no horizon: `competition-engine` indexes from the deploy
     * block and reports `settled` / `cancelled` as live reads, so a competition resolving days out
     * is still found after a restart. Returns false when the index could not be reached, which is
     * the caller's signal to fall back to the chain scan rather than to discover nothing.
     */
    async function armCompetitionsFromIndex(via: 'sweep' | 'reconcile'): Promise<boolean> {
        const index = deps.competitionIndex;
        if (index === undefined) return false;
        try {
            const rows = await index.list();
            let open = 0;
            for (const row of rows) {
                if (row.settled || row.cancelled) continue;
                open += 1;
                if (isBusyOrDone(row.id)) continue;
                // No follow-up `getCompetition` here: the index already read `settled`/`cancelled`
                // live, and `precheck` re-reads the whole state at attempt time anyway. Adding a
                // read per row would make a large index cost a request storm on every sweep.
                arm(row.id, 'competition', row.dueAtSecs, via);
            }
            lastIndexSyncAt = nowSecs();
            counters.indexSweep += 1;
            log(
                `[relayer] index ${via}: ${open} unsettled of ${rows.length} competition(s) from ` +
                    `${index.baseUrl}; ${armed.size} armed`,
            );
            return true;
        } catch (err) {
            const why =
                err instanceof Error ? (err.message.split('\n')[0] ?? err.message) : String(err);
            // LOUD. Falling back is correct, but silently falling back would hide that the horizon
            // is back — which is the exact condition that loses a long competition on a restart.
            log(
                `[relayer] competition index unreachable (${why}); falling back to the bounded ` +
                    `chain scan, which cannot see past ${deps.reconcileLookbackBlocks} blocks`,
            );
            return false;
        }
    }

    /** Arm a job discovered by id, reading its due time and its preconditions from the chain. */
    async function armJob(jobId: Hex, via: 'event' | 'sweep' | 'reconcile'): Promise<void> {
        if (isBusyOrDone(jobId)) return;
        const job = await deps.chain.getJob(jobId);
        if (job.scored || !job.delivered) return;
        if (job.category.toLowerCase() === SCORELESS_CATEGORY.toLowerCase()) return;
        arm(jobId, 'job', Number(job.lifetimeEnd), via);
    }

    /**
     * Boot reconciliation, retried.
     *
     * A one-shot reconcile is only as reliable as the RPC in the second after boot: a public
     * endpoint answering 429 right then would otherwise mean nothing in flight is ever picked up,
     * silently, with paid jobs and a funded prize left stranded. The Flare reference's keeper
     * learned this and its relayer did not — the relayer's version is a bare
     * `void reconcile().catch(console.error)`.
     */
    async function reconcile(attemptNo = 1): Promise<void> {
        const maxTries = 6;
        try {
            const jobs = await deps.chain.recentDeliveredJobs(deps.reconcileLookbackBlocks);
            for (const job of jobs) await armJob(job.jobId, 'reconcile');

            // Index first, chain scan as the fallback. Jobs keep the rolling window on purpose:
            // they are numerous and short-lived, so a scan from the deploy block would grow without
            // bound for no gain. Competitions are neither.
            const fromIndex = await armCompetitionsFromIndex('reconcile');
            let comps: readonly { competitionId: Hex }[] = [];
            if (!fromIndex) {
                comps = await deps.chain.recentCompetitions(deps.reconcileLookbackBlocks);
                for (const c of comps) {
                    if (isBusyOrDone(c.competitionId)) continue;
                    const state = await deps.chain.getCompetition(c.competitionId);
                    if (!state.exists || state.settled || state.cancelled) continue;
                    arm(c.competitionId, 'competition', Number(state.resolveAt), 'reconcile');
                }
            }

            lastReconcileAt = nowSecs();
            log(
                `[relayer] reconciled ${jobs.length} delivered job(s) from the last ` +
                    `${deps.reconcileLookbackBlocks} blocks` +
                    (fromIndex ? '' : ` and ${comps.length} competition(s) from the same window`) +
                    `; ${armed.size} armed`,
            );
        } catch (err) {
            if (stopped) return;
            if (attemptNo >= maxTries) {
                log(
                    `[relayer] reconcile gave up after ${attemptNo} attempts; the periodic sweep will retry`,
                );
                return;
            }
            const waitMs = Math.min(60_000, 2000 * 2 ** (attemptNo - 1));
            // First line only: viem's errors are multi-paragraph and the rest is noise in a log.
            const why =
                err instanceof Error ? (err.message.split('\n')[0] ?? err.message) : String(err);
            log(
                `[relayer] reconcile attempt ${attemptNo} failed (${why}); retrying in ${Math.round(waitMs / 1000)}s`,
            );
            setTimeout(() => void reconcile(attemptNo + 1), waitMs).unref();
        }
    }

    /**
     * The periodic sweep: the second discovery leg, and the re-arm path for anything that gave up.
     *
     * It also re-checks funding, because `wallet-dry` is the one pause that resolves itself the
     * moment somebody sends gas, and requiring a restart for that would be a poor trade.
     */
    async function sweep(): Promise<void> {
        if (stopped) return;
        try {
            if (paused === 'wallet-dry' || paused === 'tee-revoked') {
                const clear = await pauseCleared(paused);
                if (!clear) return;
                log(`[relayer] pause (${paused}) cleared; resuming`);
                paused = undefined;
            }
            if (paused !== undefined) return;

            const jobs = await deps.chain.recentDeliveredJobs(deps.reconcileLookbackBlocks);
            for (const job of jobs) await armJob(job.jobId, 'sweep');

            if (!(await armCompetitionsFromIndex('sweep'))) {
                const comps = await deps.chain.recentCompetitions(deps.reconcileLookbackBlocks);
                for (const c of comps) {
                    if (isBusyOrDone(c.competitionId)) continue;
                    const state = await deps.chain.getCompetition(c.competitionId);
                    if (!state.exists || state.settled || state.cancelled) continue;
                    arm(c.competitionId, 'competition', Number(state.resolveAt), 'sweep');
                }
            }
            lastReconcileAt = nowSecs();
        } catch (err) {
            const why =
                err instanceof Error ? (err.message.split('\n')[0] ?? err.message) : String(err);
            log(`[relayer] sweep failed (${why}); retrying next interval`);
        }
    }

    async function pauseCleared(reason: PauseReason): Promise<boolean> {
        try {
            if (reason === 'wallet-dry') return (await deps.chain.balance()) > 0n;
            if (reason === 'tee-revoked') {
                return (
                    (await deps.chain.activeTeeWallet()) !==
                    '0x0000000000000000000000000000000000000000'
                );
            }
        } catch {
            return false;
        }
        return false;
    }

    return {
        async start() {
            await deps.backend.preflight();

            unwatch = [
                deps.chain.onDelivered((job) => {
                    // The reference forgets the .catch here, so a transient RPC failure at delivery
                    // time is an unhandled rejection and that job is never scheduled by any path.
                    void armJob(job.jobId, 'event').catch((err: unknown) => {
                        const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
                        log(
                            `[relayer] could not arm delivered job ${job.jobId}: ${why ?? 'error'}`,
                        );
                    });
                }),
                deps.chain.onCompetitionCreated((c) => {
                    // `resolveAt` is in the event, so no follow-up read is needed at all.
                    arm(c.competitionId, 'competition', Number(c.resolveAt), 'event');
                }),
                deps.chain.onJobFinished((jobId, why) => {
                    const entry = armed.get(jobId);
                    if (entry === undefined) return;

                    // A REFUND IS NO LONGER TERMINAL BY ITSELF. `refundNotDelivered` writes the
                    // mandatory zero and `scored = true` only when NOTHING was delivered; a job
                    // that was delivered and refunded anyway (the buyer won the race, or intake
                    // rejected the delivery) stays scorable, and the settlement layer still owes it
                    // a real verdict and a receipt at `lifetimeEnd`. Cancelling the timer here
                    // would drop that permanently — and non-retryably, since `already_terminal` is
                    // never re-armed and the creation log falls below the sweep floor.
                    if (why === 'refunded') {
                        void deps.chain
                            .getJob(jobId)
                            .then((job) => {
                                if (!job.scored && job.delivered) {
                                    log(
                                        `[relayer] job ${jobId} was refunded but IS delivered and ` +
                                            `unscored; keeping the timer armed for its real score`,
                                    );
                                    return;
                                }
                                finishJob(jobId, 'refunded before scoring');
                            })
                            .catch(() => {
                                // The read is what tells the two cases apart, so a failed read must
                                // not silently pick one. Keeping the timer costs one attempt that
                                // `precheck` then no-ops; cancelling could lose a score for good.
                                log(
                                    `[relayer] could not read job ${jobId} after its refund; ` +
                                        `leaving the timer armed rather than guessing`,
                                );
                            });
                        return;
                    }
                    finishJob(jobId, 'scored elsewhere');
                }),
                deps.chain.onCompetitionFinished((competitionId, why) => {
                    const entry = armed.get(competitionId);
                    if (entry === undefined) return;
                    entry.handle.cancel();
                    armed.delete(competitionId);
                    record(competitionId, 'competition', entry.handle.dueAt, 'already_terminal', {
                        reason: why,
                    });
                }),
            ];

            await reconcile();
            sweepTimer = setInterval(() => void sweep(), deps.reconcileIntervalSecs * 1000);
            sweepTimer.unref();
        },

        stop() {
            stopped = true;
            for (const stopWatch of unwatch) stopWatch();
            unwatch = [];
            if (sweepTimer !== undefined) clearInterval(sweepTimer);
            for (const { handle } of armed.values()) handle.cancel();
            armed.clear();
            scheduler.stopAll();
        },

        status() {
            return {
                mode: deps.backend.mode,
                paused,
                armed: [...armed.entries()].map(([subjectId, entry]) => ({
                    subjectId,
                    kind: entry.kind,
                    dueAt: entry.handle.dueAt,
                    attempts: entry.handle.attempts,
                    waits: entry.handle.waits,
                    via: entry.via,
                })),
                relayed: [...ledger.values()],
                counters: { ...counters },
                lastReconcileAt,
                // Reports what is TRUE right now, not what was configured: an index that is
                // configured but unreachable reads as `chain-scan`, because that is the discovery
                // actually in force and the horizon is actually back.
                discovery:
                    deps.competitionIndex !== undefined && lastIndexSyncAt !== undefined
                        ? ('index' as const)
                        : ('chain-scan' as const),
                lastIndexSyncAt,
                needsCancel: [...ledger.values()].filter((r) => r.outcome === 'needs_cancel'),
            };
        },

        pause(reason) {
            if (reason === undefined) {
                paused = undefined;
                return;
            }
            setPaused(reason, reason);
        },
    };
}

/** Exported for the health endpoint's "who am I watching" line. */
export type { Address };
