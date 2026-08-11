/**
 * engineClient.ts — asking the TEE for a signed settlement, over HTTP.
 *
 * This is the entire relationship between the relayer and the enclave, and it is worth naming what
 * it is NOT. The Sui scheduler called an enclave over HTTP too, but it then decrypted the result
 * itself, verified an ed25519 signature itself, and wrote a score through a gateway that trusted
 * its role token. Here the enclave returns a settlement already signed for the contract, and this
 * process cannot read it, cannot alter it, and cannot produce one. It carries bytes.
 *
 * TWO RULES GOVERN THIS FILE.
 *
 * 1. **Classify on `kind`, never on message text.** The engine's `{error, kind}` wire (see
 *    `evaluation-engine/src/errors.ts`) exists precisely because the Sui scheduler had to regex the
 *    enclave's prose to decide whether a failure was the agent's fault or the oracle's, and that
 *    regex had to be kept in sync by hand with a copy in the competition engine. `EngineRefusal`
 *    carries the kind through untouched, and every decision downstream branches on it.
 *
 * 2. **Rebuild the argument tuples in exactly one place.** Every integer crosses the wire as a
 *    DECIMAL STRING (JSON numbers are IEEE doubles, and a 1e-8-unit ground truth passes 2^53 at a
 *    price around $90m), so the tuples must be reassembled with BigInt on this side. The order is
 *    the contract's, and the authority for it is `evaluation-engine/src/settlement.ts`'s
 *    `jobSettleArgs` / `competitionSettleArgs` — read those before changing anything here. The
 *    competition tuple is the dangerous one: `proofs` is NOT adjacent to `groundTruthValues`,
 *    because `entries` and `signature` sit between them.
 */

import type { Address, Hex } from 'viem';
import { backoffDelay } from './rpcRetry.js';

/** The engine's kinds, verbatim. `unauthorized` is the server's 401 shape, not an `EngineErrorKind`. */
export type EngineKind =
    | 'not-found'
    | 'too-early'
    | 'terminal'
    | 'unsupported'
    | 'upstream'
    | 'unauthorized'
    /** Ours: the engine could not be reached or answered something unparseable. */
    | 'unreachable';

/** A refusal the engine names. Never an exception type the caller has to string-match. */
export class EngineRefusal extends Error {
    constructor(
        readonly kind: EngineKind,
        message: string,
        readonly status?: number,
    ) {
        super(message);
        this.name = 'EngineRefusal';
    }
}

export interface WireFeedProof {
    readonly proof: readonly Hex[];
    readonly body: {
        readonly votingRoundId: number;
        readonly id: Hex;
        readonly value: number;
        readonly turnoutBPS: number;
        readonly decimals: number;
    };
}

export interface WireJobSettlement {
    readonly jobId: Hex;
    readonly agent: Address;
    readonly score: number;
    readonly groundTruthValue: string;
    readonly receiptHash: Hex;
    readonly receipt: Hex;
    readonly proof: WireFeedProof;
    readonly signature: Hex;
}

export interface WireCompetitionSettlement {
    readonly competitionId: Hex;
    readonly feedIds: readonly Hex[];
    readonly groundTruthValues: readonly string[];
    readonly entries: readonly { readonly agent: Address; readonly score: string }[];
    readonly receiptHash: Hex;
    readonly receipt: Hex;
    readonly proofs: readonly WireFeedProof[];
    readonly signature: Hex;
}

/** `JobEscrow.scoreJob` — JobEscrow.sol:382-390. */
export type JobSettleArgs = readonly [Hex, Hex, number, bigint, Hex, FeedDataWithProof, Hex];

/** `SealedCompetition.settle` — SealedCompetition.sol:480-489. */
export type CompetitionSettleArgs = readonly [
    Hex,
    Hex,
    readonly Hex[],
    readonly bigint[],
    readonly { agent: Address; score: bigint }[],
    Hex,
    readonly FeedDataWithProof[],
    Hex,
];

export interface FeedDataWithProof {
    readonly proof: readonly Hex[];
    readonly body: {
        readonly votingRoundId: number;
        readonly id: Hex;
        readonly value: number;
        readonly turnoutBPS: number;
        readonly decimals: number;
    };
}

/** The four states `evaluation-engine`'s `bindingOf` names. Consumed by keyWatch, fetched here. */
export type TeeBinding = 'bound' | 'stale-key' | 'other-instance' | 'unregistered';

export interface EngineHealth {
    readonly chainId: number | undefined;
    readonly tee: { readonly address: Address | undefined; readonly publicKey: Hex | undefined };
    readonly binding: TeeBinding | undefined;
    readonly imageDigest: string | undefined;
}

export interface EngineClient {
    readonly baseUrl: string;
    readonly scoreJob: (jobId: Hex) => Promise<JobSettleArgs>;
    readonly settleCompetition: (competitionId: Hex) => Promise<CompetitionSettleArgs>;
    readonly health: () => Promise<EngineHealth>;
    readonly pubkey: () => Promise<{ address: Address; publicKey: Hex }>;
    readonly attestation: () => Promise<{ token: string; address: Address; simulated: boolean }>;
}

export interface EngineClientOptions {
    readonly baseUrl: string;
    /** Sent as `x-intake-token`. The engine guards its POST routes only when it has one set. */
    readonly token: string | undefined;
    readonly timeoutMs: number;
    /** A shorter budget for the cheap GETs keyWatch polls. */
    readonly healthTimeoutMs?: number;
}

/** `proof` and `proofs` cross as plain JSON; the shape already matches the Solidity struct. */
function toFeedProof(wire: WireFeedProof): FeedDataWithProof {
    return { proof: wire.proof, body: wire.body };
}

/**
 * Rebuild `JobEscrow.scoreJob`'s arguments.
 *
 * Mirrors `evaluation-engine/src/settlement.ts::jobSettleArgs`. `score` stays a NUMBER because the
 * parameter is uint8; `groundTruthValue` becomes a BigInt because it is uint256 and arrived as a
 * string for that reason.
 */
export function jobSettleArgs(wire: WireJobSettlement): JobSettleArgs {
    return [
        wire.jobId,
        wire.receiptHash,
        wire.score,
        BigInt(wire.groundTruthValue),
        wire.signature,
        toFeedProof(wire.proof),
        wire.receipt,
    ];
}

/**
 * Rebuild `SealedCompetition.settle`'s arguments.
 *
 * Mirrors `evaluation-engine/src/settlement.ts::competitionSettleArgs`. Note the order: `entries`
 * and `signature` sit BETWEEN `groundTruthValues` and `proofs`. An entry's `score` is uint64 — a
 * performance metric around 1e6, not the uint8 a job carries — so it becomes a BigInt.
 */
export function competitionSettleArgs(wire: WireCompetitionSettlement): CompetitionSettleArgs {
    return [
        wire.competitionId,
        wire.receiptHash,
        wire.feedIds,
        wire.groundTruthValues.map((v) => BigInt(v)),
        wire.entries.map((e) => ({ agent: e.agent, score: BigInt(e.score) })),
        wire.signature,
        wire.proofs.map(toFeedProof),
        wire.receipt,
    ];
}

const KNOWN_KINDS = new Set<string>([
    'not-found',
    'too-early',
    'terminal',
    'unsupported',
    'upstream',
    'unauthorized',
]);

/**
 * Turn a non-2xx answer into a typed refusal.
 *
 * An unrecognised body is `upstream` rather than a guess: a proxy's HTML error page or a truncated
 * response says the engine is unwell, which is retryable, and inventing a terminal kind from an
 * unparseable body would abandon a paid job on a bad gateway.
 */
function refusalFrom(status: number, body: string): EngineRefusal {
    let kind: EngineKind = 'upstream';
    let message = body.slice(0, 300);
    try {
        const parsed = JSON.parse(body) as { error?: unknown; kind?: unknown };
        if (typeof parsed.kind === 'string' && KNOWN_KINDS.has(parsed.kind)) {
            kind = parsed.kind as EngineKind;
        } else if (status === 401) {
            kind = 'unauthorized';
        }
        if (typeof parsed.error === 'string') message = parsed.error;
    } catch {
        if (status === 401) kind = 'unauthorized';
    }
    return new EngineRefusal(kind, message, status);
}

export function makeEngineClient(options: EngineClientOptions): EngineClient {
    const base = options.baseUrl.replace(/\/+$/, '');

    async function call<T>(
        path: string,
        init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs: number },
    ): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), init.timeoutMs);
        try {
            const res = await fetch(`${base}${path}`, {
                method: init.method,
                signal: controller.signal,
                headers: {
                    ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(options.token === undefined ? {} : { 'x-intake-token': options.token }),
                },
                ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
            });
            const text = await res.text();
            if (!res.ok) throw refusalFrom(res.status, text);
            return JSON.parse(text) as T;
        } catch (err) {
            if (err instanceof EngineRefusal) throw err;
            // A timeout or a dropped socket is the engine being unreachable, which is retryable and
            // must never be mistaken for a refusal: an enclave that is merely restarting would
            // otherwise look like one that answered "this can never settle".
            const detail = err instanceof Error ? err.message : String(err);
            const why =
                err instanceof Error && err.name === 'AbortError'
                    ? `no answer within ${init.timeoutMs}ms`
                    : detail;
            throw new EngineRefusal('unreachable', `${base}${path}: ${why}`);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Retry only what the TRANSPORT lost — never a refusal the engine actually made.
     *
     * The distinction is load-bearing and it is easy to get wrong here, because `EngineRefusal`
     * carries an HTTP status and `rpcRetry.isTransient` classifies on a carried status first. So a
     * 502 `upstream` refusal looks transient to it, and wrapping the whole call in `withRetry`
     * silently retried the engine three times INSIDE each scheduler attempt — multiplying a
     * 30-attempt budget into 90 requests against a process that also serves the intake engine's
     * money path. Exactly the multiplicative layering this module's header forbids.
     *
     * So a refusal — any refusal the engine named, including `upstream` — goes straight back to the
     * scheduler, which owns the retry: it has the jitter, the interval and the give-up. Only a
     * connection this process lost on the way (`unreachable`) is worth a quick second try, because
     * that one never reached the engine at all.
     */
    async function post<T>(path: string, body: unknown): Promise<T> {
        const maxAttempts = 3;
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await call<T>(path, { method: 'POST', body, timeoutMs: options.timeoutMs });
            } catch (err) {
                const lost = err instanceof EngineRefusal && err.kind === 'unreachable';
                if (!lost || attempt >= maxAttempts) throw err;
                await new Promise((r) => setTimeout(r, backoffDelay(attempt, 500, 4_000)));
            }
        }
    }

    return {
        baseUrl: base,

        async scoreJob(jobId) {
            return jobSettleArgs(await post<WireJobSettlement>('/score-job', { jobId }));
        },

        async settleCompetition(competitionId) {
            return competitionSettleArgs(
                await post<WireCompetitionSettlement>('/settle-competition', { competitionId }),
            );
        },

        async health() {
            const raw = await call<{
                chainId?: number;
                tee?: { address?: Address; publicKey?: Hex };
                imageDigest?: string;
                registered?: { binding?: TeeBinding };
            }>('/health', {
                method: 'GET',
                timeoutMs: options.healthTimeoutMs ?? options.timeoutMs,
            });
            return {
                chainId: raw.chainId,
                tee: { address: raw.tee?.address, publicKey: raw.tee?.publicKey },
                binding: raw.registered?.binding,
                imageDigest: raw.imageDigest,
            };
        },

        pubkey: () =>
            call<{ address: Address; publicKey: Hex }>('/pubkey', {
                method: 'GET',
                timeoutMs: options.healthTimeoutMs ?? options.timeoutMs,
            }),

        attestation: () =>
            call<{ token: string; address: Address; simulated: boolean }>('/attestation', {
                method: 'GET',
                timeoutMs: options.timeoutMs,
            }),
    };
}
