/**
 * indexClient.ts — the competition index, read as a discovery source.
 *
 * WHY THIS EXISTS. The relayer finds competitions three ways: the live `CompetitionCreated` event,
 * a boot `reconcile()`, and a periodic `sweep()`. The first arms an IN-MEMORY timer, and both scans
 * are floored by `RECONCILE_LOOKBACK_BLOCKS` — a rolling window measured backwards from the head.
 * So a competition resolving further out than that window is held by the timer alone, and a restart
 * destroys it while its creation log has already fallen below the floor. Nothing looks for it again:
 * the prize and every stake sit until `resolveAt + CANCEL_WINDOW` makes `cancel` permissionless
 * three days later, which REFUNDS rather than settles — the agents that did the work are not paid
 * and no receipt is ever published. A six-hour competition is enough to reach this, and a six-hour
 * competition is the demo shape. (BUGS.md 43.)
 *
 * `competition-engine` already solved the discovery half: it indexes from the deploy block, never a
 * rolling window, and serves `settled` / `cancelled` / `endsAt` as LIVE contract reads rather than
 * from its index. That is exactly what an arming caller needs, so this reads it rather than
 * duplicating the scan. The chain scan stays as the fallback and as the whole path when no index is
 * configured — a discovery source that is down must degrade to the old behaviour, not to nothing.
 *
 * ONE GOTCHA, PINNED BY A TEST: `endsAt` is MILLISECONDS (`resolveAt * 1000` in the engine's DTO)
 * while `arm()` takes unix SECONDS. Arming on the raw number would schedule every competition ~50
 * thousand years out, which no timer fires and no test notices unless it looks.
 */

import type { Hex } from 'viem';

export interface IndexedCompetition {
    readonly id: Hex;
    /** Unix SECONDS, converted from the DTO's millisecond `endsAt`. */
    readonly dueAtSecs: number;
    readonly settled: boolean;
    readonly cancelled: boolean;
}

export interface CompetitionIndexClient {
    readonly baseUrl: string;
    /** Every competition the index knows about, including finished ones. */
    list(): Promise<readonly IndexedCompetition[]>;
}

export interface CompetitionIndexOptions {
    readonly baseUrl: string;
    readonly timeoutMs: number;
}

/** A bytes32 id, lowercased. Anything else is a shape this relayer must not arm on. */
function asId(value: unknown): Hex | undefined {
    if (typeof value !== 'string') return undefined;
    const id = value.toLowerCase();
    return /^0x[0-9a-f]{64}$/.test(id) ? (id as Hex) : undefined;
}

export function makeCompetitionIndexClient(
    options: CompetitionIndexOptions,
): CompetitionIndexClient {
    const base = options.baseUrl.replace(/\/+$/, '');

    return {
        baseUrl: base,

        async list() {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), options.timeoutMs);
            try {
                const res = await fetch(`${base}/competitions`, {
                    method: 'GET',
                    signal: controller.signal,
                });
                const text = await res.text();
                if (!res.ok) {
                    throw new Error(`${res.status}: ${text.slice(0, 300)}`);
                }
                const body = JSON.parse(text) as { competitions?: unknown };
                if (!Array.isArray(body.competitions)) {
                    throw new Error('no `competitions` array in the response');
                }

                const out: IndexedCompetition[] = [];
                for (const raw of body.competitions) {
                    const row = raw as Record<string, unknown>;
                    const id = asId(row['id']);
                    // A row this client cannot read is SKIPPED rather than fatal. One malformed
                    // entry must not cost the discovery of every other competition in the list.
                    if (id === undefined) continue;
                    const endsAtMs = Number(row['endsAt']);
                    if (!Number.isFinite(endsAtMs)) continue;
                    out.push({
                        id,
                        dueAtSecs: Math.floor(endsAtMs / 1000),
                        settled: row['settled'] === true,
                        cancelled: row['cancelled'] === true,
                    });
                }
                return out;
            } catch (err) {
                const why =
                    err instanceof Error && err.name === 'AbortError'
                        ? `no answer within ${options.timeoutMs}ms`
                        : err instanceof Error
                          ? err.message
                          : String(err);
                throw new Error(`${base}/competitions: ${why}`);
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
