/**
 * schedule.ts — arming a timer for something the chain will only accept later.
 *
 * WHY A RETRY LOOP AND NOT A SINGLE TIMER. FTSO anchor rounds finalize every 90 seconds and the DA
 * layer trails live time by roughly two rounds, so a settlement built at the exact instant a job
 * becomes due asks for an oracle round that does not exist yet. The first attempt legitimately
 * fails. With one shot that meant the job was never scored again, by anyone, ever — the Flare
 * reference records that as the reason its keeper grew this loop.
 *
 * Retrying is also what lets the delay stay OPTIMISTIC. `settleDelaySecs` defaults to 150s rather
 * than a worst-case 240s, because being early costs one cheap retry while being late costs every
 * settlement the difference. Do not "optimise" the delay to zero: that spends the whole attempt
 * budget on a round that cannot exist yet.
 *
 * THE TWO COUNTERS ARE THE DESIGN. The Flare reference has one, and it conflates two situations
 * that are nothing alike:
 *
 *   - A PRECONDITION is not met: the intake engine has not released the escrow yet, the oracle
 *     round has not finalized, the chain's clock has not passed the due time. Nothing is wrong.
 *     Waiting is the correct behaviour and it must not consume a budget, or a job whose intake
 *     release is merely slow gets abandoned after ten minutes while everything is working.
 *   - An ATTEMPT failed: the DA layer errored, a write reverted for a reason we can retry, the
 *     engine was unreachable. Something IS wrong, and an unbounded loop against it is how a broken
 *     item retries forever at the expense of the gas that would settle the working ones.
 *
 * So preconditions re-arm freely and only real failures spend attempts. The bound is not a way to
 * abandon work either: the relayer's periodic sweep re-arms anything that gave up, with a fresh
 * budget, so exhaustion means "stop hammering this for now", never "this job is lost".
 */

export type Verdict =
    /** Finished. Do not re-arm. */
    | { readonly done: true }
    /** Not yet, and nothing is wrong. Re-arm without spending an attempt. */
    | { readonly done: false; readonly spend: false; readonly reason: string }
    /** Something failed. Re-arm and spend an attempt. */
    | { readonly done: false; readonly spend: true; readonly reason: string };

export interface ScheduleOptions {
    /** Seconds past the due time before the first attempt. Absorbs oracle finalization lag. */
    readonly settleDelaySecs: number;
    readonly retryIntervalSecs: number;
    /** Attempts that may FAIL before giving up. Precondition waits are not counted against it. */
    readonly maxAttempts: number;
    /** Spread retries so a fleet of relayers does not hit a rate-limited RPC in lockstep. */
    readonly jitter?: (baseMs: number) => number;
    readonly log?: (line: string) => void;
}

export interface Armed {
    readonly label: string;
    /** Unix seconds the subject becomes due on chain. */
    readonly dueAt: number;
    /** Failed attempts so far. Precondition waits are excluded by design. */
    readonly attempts: number;
    readonly waits: number;
    readonly cancel: () => void;
}

export interface Scheduler {
    /** Arm a timer. Returns a handle whose `cancel` stops it and removes it from the timer set. */
    readonly arm: (
        dueAtSecs: number,
        label: string,
        run: () => Promise<Verdict>,
        onGiveUp: (attempts: number, lastReason: string) => void,
    ) => Armed;
    /** Clear every pending timer. Used by the shutdown path. */
    readonly stopAll: () => void;
    readonly pending: () => number;
}

const nowSecs = (): number => Math.floor(Date.now() / 1000);

/** Up to 25% additive jitter, matching `rpcRetry.backoffDelay`'s shape. */
function defaultJitter(baseMs: number): number {
    return baseMs + Math.random() * baseMs * 0.25;
}

export function makeScheduler(options: ScheduleOptions): Scheduler {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const jitter = options.jitter ?? defaultJitter;
    const log = options.log ?? ((): void => {});

    function arm(
        dueAtSecs: number,
        label: string,
        run: () => Promise<Verdict>,
        onGiveUp: (attempts: number, lastReason: string) => void,
    ): Armed {
        let attempts = 0;
        let waits = 0;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const fireIn = (delayMs: number): void => {
            if (cancelled) return;
            const t = setTimeout(() => {
                timers.delete(t);
                if (cancelled) return;
                void run()
                    .then((verdict) => {
                        if (cancelled || verdict.done) return;
                        if (!verdict.spend) {
                            // A precondition. Free by design: see the header.
                            waits += 1;
                            fireIn(jitter(options.retryIntervalSecs * 1000));
                            return;
                        }
                        attempts += 1;
                        if (attempts >= options.maxAttempts) {
                            log(
                                `[relayer] ${label}: giving up after ${attempts} failed attempt(s) (${verdict.reason}); the next sweep will re-arm it`,
                            );
                            onGiveUp(attempts, verdict.reason);
                            return;
                        }
                        fireIn(jitter(options.retryIntervalSecs * 1000));
                    })
                    .catch((err: unknown) => {
                        // A throw is an attempt that failed, same as a returned failure. The
                        // difference is only that nothing classified it, so it is worth a line.
                        if (cancelled) return;
                        attempts += 1;
                        const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
                        log(`[relayer] ${label} attempt ${attempts}: ${why ?? 'unknown error'}`);
                        if (attempts >= options.maxAttempts) {
                            onGiveUp(attempts, why ?? 'unknown error');
                            return;
                        }
                        fireIn(jitter(options.retryIntervalSecs * 1000));
                    });
            }, delayMs);
            timers.add(t);
            timer = t;
        };

        // A past-due subject fires immediately plus the settle delay, which is what makes boot
        // reconciliation work: everything discovered late is simply due now.
        const waitMs = Math.max(0, dueAtSecs - nowSecs()) * 1000 + options.settleDelaySecs * 1000;
        fireIn(waitMs);

        return {
            label,
            dueAt: dueAtSecs,
            get attempts() {
                return attempts;
            },
            get waits() {
                return waits;
            },
            cancel() {
                cancelled = true;
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timers.delete(timer);
                }
            },
        };
    }

    return {
        arm,
        stopAll() {
            for (const t of timers) clearTimeout(t);
            timers.clear();
        },
        pending: () => timers.size,
    };
}
