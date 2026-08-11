/**
 * rpcRetry.ts — transient-failure retry, kept from the Sui service and pruned to what still applies.
 *
 * THERE ARE THREE RETRY POLICIES IN THIS PROCESS AND THAT IS DELIBERATE. Collapsing them would
 * either multiply attempts or apply the wrong one to a write, so the split is written down here:
 *
 *   1. `quadra-core`'s own `withRetry`, baked into `getLogsChunked`. It is the log walker's
 *      internal policy, shared by five processes, and changing it is a cross-repo decision. We do
 *      not wrap the walker; it already retries.
 *   2. This file, for outbound HTTP to the evaluation engine and for one-off chain reads. Richer
 *      than core's: it classifies on a carried HTTP status first, then on message shape, and it
 *      jitters so a fleet of relayers does not retry in lockstep.
 *   3. `chain.ts`'s `classifyTxError`, for writes. Writes are NEVER blanket-retried — whether to
 *      resend depends on WHICH revert came back, and a broadcast transaction that lost its receipt
 *      must not be retried at all. That is a policy decision per error name, not a transport
 *      concern, so it does not belong here.
 *
 * viem's own transport retry is disabled at construction (`retryCount: 0`) so that (2) and (3) are
 * the only things counting attempts.
 *
 * What was removed from the Sui original: `retryingRpcTransport` and `resolveRpcUrl` (built on
 * `@mysten/sui`'s JsonRpcHTTPTransport and the `DATA_BASE_URL` env of a data layer that no longer
 * exists), and the oracle/DNS branches of `isTransient`, which matched the Nautilus enclave's
 * reqwest-shaped 400 bodies. The EVM-side strings replace them.
 */

/** HTTP statuses that signal a transient upstream problem worth retrying. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const DEFAULT_MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 250;
const MAX_DELAY_MS = 4000;

/**
 * Tunable retry timing. Defaults suit fast RPC reads; callers facing a slower eventual-consistency
 * window pass a longer profile.
 */
export interface RetryOptions {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    /** Called before each backoff sleep — the only visibility into a retry storm. */
    onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Exponential backoff capped at maxDelayMs, plus up to 25% jitter to break up a thundering herd. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
    const exp = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
    return exp + Math.random() * exp * 0.25;
}

/**
 * A `fetch` drop-in that retries transient upstream failures with backoff and jitter.
 *
 * The body drain on a retryable status is not incidental: without it the socket cannot be reused,
 * so a rate-limited endpoint gets a fresh connection per attempt at exactly the moment it is
 * asking for fewer.
 */
export function makeRetryingFetch(maxAttempts: number = DEFAULT_MAX_ATTEMPTS): typeof fetch {
    return async function retryingFetch(
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
    ): Promise<Response> {
        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const res = await fetch(input, init);
                if (!RETRYABLE_STATUS.has(res.status) || attempt === maxAttempts) return res;
                // Drain the body so the underlying connection can be reused on retry.
                await res.arrayBuffer().catch(() => undefined);
            } catch (error) {
                lastError = error;
                if (attempt === maxAttempts) throw error;
            }
            await sleep(backoffDelay(attempt, BASE_DELAY_MS, MAX_DELAY_MS));
        }
        throw lastError;
    };
}

/**
 * Whether an error looks transient.
 *
 * A carried HTTP status wins over message matching, because a status is a fact and a message is a
 * guess. The EVM strings below are the ones a public RPC actually produces under load: a nonce
 * that lost a race, a replacement priced under the pending one, and a head that moved between the
 * block number we read and the block we asked for.
 */
export function isTransient(error: unknown): boolean {
    const status = (error as { status?: number } | null)?.status;
    if (typeof status === 'number') return RETRYABLE_STATUS.has(status);
    const message = error instanceof Error ? error.message : String(error);
    return /\b(429|502|503|504)\b|too many requests|rate limit|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|terminated|network error|timed? ?out|nonce too low|replacement transaction underpriced|header not found|cannot query unfinalized data/i.test(
        message,
    );
}

/**
 * Retry an arbitrary async operation on transient errors.
 *
 * Non-transient errors are rethrown on the FIRST attempt. That asymmetry is the point: a 409 from
 * the engine saying "not yet" is a schedule decision for the caller, not something to spin on here.
 */
export async function withRetry<T>(
    fn: () => Promise<T>,
    opts: number | RetryOptions = DEFAULT_MAX_ATTEMPTS,
): Promise<T> {
    const {
        maxAttempts = DEFAULT_MAX_ATTEMPTS,
        baseDelayMs = BASE_DELAY_MS,
        maxDelayMs = MAX_DELAY_MS,
        onRetry,
    } = typeof opts === 'number' ? { maxAttempts: opts } : opts;

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (attempt === maxAttempts || !isTransient(error)) throw error;
            const delay = backoffDelay(attempt, baseDelayMs, maxDelayMs);
            onRetry?.(attempt, error, delay);
            await sleep(delay);
        }
    }
    throw lastError;
}
