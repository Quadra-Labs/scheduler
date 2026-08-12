/**
 * chain.ts — the relayer's entire relationship with the chain.
 *
 * This file holds the relayer key, and it is worth being precise about what that key is: it pays
 * gas. `scoreJob` and `settle` are PERMISSIONLESS — they authenticate the TEE signature carried in
 * their arguments and ignore `msg.sender` entirely. So unlike the intake engine, whose key IS its
 * authority and which refuses to boot if `JobEscrow.intake()` names someone else, this process has
 * nothing to check at boot and nothing to lose if the key leaks beyond the balance on it. Anyone
 * else can send the same transaction with their own key and it lands identically.
 *
 * Nothing here throws for an expected failure. Every write returns a typed `TxOutcome` carrying the
 * contract's own `errorName`, because the relayer's decisions genuinely depend on WHICH revert it
 * was: `AlreadyScored` means the work is done and the timer should stop; `TooEarly` means our clock
 * ran ahead of the chain's and the timer should re-arm without spending its budget; `TeeRevoked`
 * means an operator deliberately paused settlement and NOTHING should be retried until they undo
 * it. Collapsing those into one "it failed" is how a settled job is retried forever and a paused
 * system looks like a broken one.
 *
 * Modelled closely on `intake-engine/src/chain.ts`, deliberately: the two processes have the same
 * shape (watch, reconcile, write, classify) and a reader comparing them should find the same code.
 */

import {
    BaseError,
    ContractFunctionRevertedError,
    TransactionNotFoundError,
    TransactionReceiptNotFoundError,
    WaitForTransactionReceiptTimeoutError,
    createPublicClient,
    createWalletClient,
    defineChain,
    http,
    type Abi,
    type Account,
    type Address,
    type Hex,
    type PublicClient,
    type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getLogsChunked, withWriteLock } from 'quadra-core';
import { jobEscrowAbi, sealedCompetitionAbi, teeRegistryAbi } from './abis.js';

/** Coston2. Gas is native C2FLR; escrow, stakes and prizes are ERC-20 QUADRA. */
export const coston2 = defineChain({
    id: 114,
    name: 'Flare Testnet Coston2',
    nativeCurrency: { name: 'Coston2 Flare', symbol: 'C2FLR', decimals: 18 },
    rpcUrls: { default: { http: ['https://coston2-api.flare.network/ext/C/rpc'] } },
    blockExplorers: {
        default: { name: 'Coston2 Explorer', url: 'https://coston2-explorer.flare.network' },
    },
    testnet: true,
});

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

export interface RelayerChainConfig {
    readonly rpcUrl: string;
    readonly chainId: number;
    readonly privateKey: Hex;
    readonly jobEscrow: Address;
    readonly sealedCompetition: Address;
    readonly teeRegistry: Address;
    /** Discovery floor. Never scan below it: those blocks cannot contain our events. */
    readonly fromBlock: bigint;
    readonly pollMs?: number;
    readonly rpcTimeoutMs?: number;
    readonly txTimeoutMs?: number;
    readonly confirmations?: number;
    /** Where a watcher or a failed write reports itself. Without it, a dead watcher is silent. */
    readonly onError?: (where: string, err: unknown) => void;
}

/** All nine fields `JobEscrow.jobs` stores. */
export interface JobState {
    readonly user: Address;
    readonly agent: Address;
    /** `keccak256(bytes(evaluatorId))`. The scoreless convention is expressed entirely through it. */
    readonly category: Hex;
    readonly escrow: bigint;
    /** Unix SECONDS throughout — the contract works in seconds, the Sui original in milliseconds. */
    readonly deliveryDeadline: bigint;
    /** When scoring becomes due. NOT carried by `Delivered`, which is why discovery reads the job. */
    readonly lifetimeEnd: bigint;
    readonly delivered: boolean;
    /** True in EITHER direction — paid out or refunded. `scoreJob` requires it. */
    readonly released: boolean;
    readonly scored: boolean;
}

/** The subset of `SealedCompetition.competitions`' fifteen fields the relayer acts on. */
export interface CompetitionState {
    readonly evaluatorId: string;
    readonly category: Hex;
    readonly resolveAt: bigint;
    /** Existence is this flag, never `resolveAt != 0`. */
    readonly exists: boolean;
    readonly settled: boolean;
    readonly cancelled: boolean;
    readonly creator: Address;
}

export interface DeliveredJob {
    readonly jobId: Hex;
    readonly agent: Address;
    readonly blockNumber: bigint;
}

export interface CreatedCompetition {
    readonly competitionId: Hex;
    readonly evaluatorId: string;
    /** Carried by the event, so a competition timer needs no follow-up read. */
    readonly resolveAt: bigint;
    readonly blockNumber: bigint;
}

export type TxErrorKind =
    | 'insufficient_funds'
    /** The contract said no, before any gas was spent. Deterministic: it will say no again. */
    | 'reverted'
    | 'nonce_error'
    | 'rpc_error'
    | 'timeout'
    /** Mined, and the EVM rejected it. The simulation passed, so state moved in between. */
    | 'reverted_onchain'
    /** Broadcast, but no receipt arrived. It may still land: do NOT retry, reconcile. */
    | 'unconfirmed';

export type TxOutcome =
    | { readonly ok: true; readonly hash: Hex; readonly blockNumber: bigint }
    | {
          readonly ok: false;
          readonly kind: TxErrorKind;
          readonly message: string;
          readonly retryable: boolean;
          /** The contract's custom error, when the node gave one. The relayer branches on this. */
          readonly errorName?: string | undefined;
          /** Set once broadcast: the transaction to reconcile against the chain. */
          readonly hash?: Hex | undefined;
      };

/**
 * Classify a failed write.
 *
 * The distinction that matters: a revert is DETERMINISTIC — the contract said no, and it will say
 * no again — while a dropped socket or a rate limit is not. Retrying the first burns gas on a
 * transaction that cannot land; failing to retry the second strands work an agent has already done.
 *
 * A near-copy of `intake-engine/src/chain.ts::classifyTxError`. Kept as a copy rather than shared
 * because the two engines revert on different error names and the shared part is twenty lines of
 * string matching; a common module would invite one engine's taxonomy into the other's decisions.
 */
export function classifyTxError(err: unknown): {
    kind: TxErrorKind;
    message: string;
    retryable: boolean;
    errorName?: string | undefined;
} {
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();

    if (err instanceof BaseError) {
        const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
        if (reverted instanceof ContractFunctionRevertedError) {
            const errorName = reverted.data?.errorName;
            const reason = errorName ?? reverted.reason ?? 'the contract rejected the call';
            return {
                kind: 'reverted',
                message: `reverted: ${reason}`,
                retryable: false,
                errorName,
            };
        }
    }

    if (lower.includes('insufficient funds') || lower.includes('exceeds balance')) {
        // Not retryable on its own: gas does not appear by trying again. For this process it means
        // the relayer wallet is out of C2FLR, which stops every settlement at once — so the caller
        // turns it into a global pause rather than a per-item failure.
        return { kind: 'insufficient_funds', message, retryable: false };
    }
    if (lower.includes('nonce') || lower.includes('replacement transaction underpriced')) {
        // Retryable once the in-flight transaction settles, which the write lock serializes. Seeing
        // this at all means something else is signing with this key — a second relayer instance.
        return { kind: 'nonce_error', message, retryable: true };
    }
    // A receipt that never arrived is NOT a plain timeout. The transaction is broadcast and may
    // still be mined, so re-sending it is how the same settlement is submitted twice — which the
    // contract's own guards would reject, but only after paying for the attempt.
    if (
        err instanceof WaitForTransactionReceiptTimeoutError ||
        err instanceof TransactionNotFoundError ||
        err instanceof TransactionReceiptNotFoundError
    ) {
        return { kind: 'unconfirmed', message, retryable: false };
    }
    if (lower.includes('timeout') || lower.includes('timed out')) {
        return { kind: 'timeout', message, retryable: true };
    }
    if (
        lower.includes('fetch failed') ||
        lower.includes('econnreset') ||
        lower.includes('etimedout') ||
        lower.includes('enotfound') ||
        lower.includes('eai_again') ||
        lower.includes('socket hang') ||
        lower.includes('429') ||
        lower.includes('rate limit')
    ) {
        return { kind: 'rpc_error', message, retryable: true };
    }
    // Unknown. Treated as NOT retryable, because retrying something we cannot classify is how a
    // loop burns the wallet's gas on a call that was never going to work.
    return { kind: 'rpc_error', message, retryable: false };
}

export interface RelayerChain {
    readonly account: Address;
    readonly publicClient: PublicClient;

    // --- reads ---
    readonly getJob: (jobId: Hex) => Promise<JobState>;
    readonly getCompetition: (competitionId: Hex) => Promise<CompetitionState>;
    readonly activeTeeWallet: () => Promise<Address>;
    readonly activeTeePublicKey: () => Promise<Hex>;
    readonly balance: () => Promise<bigint>;
    readonly blockNumber: () => Promise<bigint>;
    readonly hasCode: (address: Address) => Promise<boolean>;

    // --- discovery ---
    readonly recentDeliveredJobs: (lookbackBlocks: bigint) => Promise<DeliveredJob[]>;
    readonly recentCompetitions: (lookbackBlocks: bigint) => Promise<CreatedCompetition[]>;

    // --- watchers ---
    readonly onDelivered: (handler: (job: DeliveredJob) => void) => () => void;
    readonly onCompetitionCreated: (handler: (c: CreatedCompetition) => void) => () => void;
    /** Terminal signals. Each one cancels an armed timer rather than letting it discover a revert. */
    readonly onJobFinished: (
        handler: (jobId: Hex, why: 'scored' | 'refunded') => void,
    ) => () => void;
    readonly onCompetitionFinished: (
        handler: (competitionId: Hex, why: 'settled' | 'cancelled') => void,
    ) => () => void;

    // --- writes ---
    readonly send: (
        label: string,
        target: Address,
        abi: Abi,
        functionName: string,
        args: readonly unknown[],
        value?: bigint,
    ) => Promise<TxOutcome>;
}

const DEFAULT_POLL_MS = 3_000;
const DEFAULT_TX_TIMEOUT_MS = 120_000;

/**
 * Parse a `Delivered` log.
 *
 * A named function rather than an inline field check, so a decode failure is REPORTED. Filtering
 * malformed logs away inside `onLogs` makes genuine ABI drift look identical to a quiet stretch
 * with no deliveries — and this repo has five hand-written ABI copies to drift from.
 */
function parseDelivered(
    args: Record<string, unknown>,
    blockNumber: bigint | null,
): DeliveredJob | undefined {
    const { jobId, agent } = args as Partial<{ jobId: Hex; agent: Address }>;
    if (jobId === undefined || agent === undefined) return undefined;
    return { jobId, agent, blockNumber: blockNumber ?? 0n };
}

function parseCreated(
    args: Record<string, unknown>,
    blockNumber: bigint | null,
): CreatedCompetition | undefined {
    const { competitionId, evaluatorId, resolveAt } = args as Partial<{
        competitionId: Hex;
        evaluatorId: string;
        resolveAt: bigint;
    }>;
    if (competitionId === undefined || resolveAt === undefined) return undefined;
    return {
        competitionId,
        evaluatorId: evaluatorId ?? '',
        resolveAt,
        blockNumber: blockNumber ?? 0n,
    };
}

export function makeRelayerChain(config: RelayerChainConfig): RelayerChain {
    const chain = config.chainId === coston2.id ? coston2 : { ...coston2, id: config.chainId };
    // `retryCount: 0` is load-bearing: our own retry policies are the only ones counting attempts.
    // Leaving viem's default on multiplies every budget in this process by three.
    const transport = http(config.rpcUrl, {
        retryCount: 0,
        timeout: config.rpcTimeoutMs ?? 10_000,
    });
    const account: Account = privateKeyToAccount(config.privateKey);

    const publicClient: PublicClient = createPublicClient({ chain, transport });
    const walletClient: WalletClient = createWalletClient({ chain, transport, account });
    const pollingInterval = config.pollMs ?? DEFAULT_POLL_MS;
    const report = (where: string, err: unknown): void => config.onError?.(where, err);

    /** The floor for any scan: never below `fromBlock`, never below zero. */
    function floorFor(head: bigint, lookbackBlocks: bigint): bigint {
        const back = head > lookbackBlocks ? head - lookbackBlocks : 0n;
        return back > config.fromBlock ? back : config.fromBlock;
    }

    /**
     * The one cross-package type boundary in this repo, isolated here on purpose.
     *
     * `quadra-core` arrives as a `file:` dependency, so its `viem` and ours are two PHYSICAL copies
     * on disk (2.55.10 under `data`'s pnpm store, ours under `node_modules`). Structurally
     * identical, nominally distinct — and under `exactOptionalPropertyTypes` TypeScript refuses to
     * unify them. The migration plan flagged this exact hazard: the Sui repo hit it with two copies
     * of a chain SDK and documented it in its e2e harness.
     *
     * The alternatives were worse. Dropping `exactOptionalPropertyTypes` would weaken every file
     * here to satisfy one import; vendoring core as a tarball (what `evaluation-engine` does,
     * because its image hash must be self-contained) would freeze this repo against a snapshot of
     * the shared library. So the cast is confined to the argument that crosses, and nothing else in
     * the repo loses a check.
     *
     * It is safe in the way a cast can be: only the CLIENT crosses, `getLogsChunked` uses it for
     * `getBlockNumber` alone, and the log decoding happens in our own `fetch` callback under our
     * own types.
     */
    const coreClient = publicClient as unknown as Parameters<
        typeof getLogsChunked<never>
    >[0]['client'];

    /**
     * A generic terminal-event watcher. Both markets emit "this subject is finished" events, and
     * the relayer's reaction to all of them is identical: cancel the timer, record the outcome.
     */
    function watchTerminal<K extends string>(
        address: Address,
        abi: Abi,
        events: readonly { readonly eventName: string; readonly why: K; readonly idKey: string }[],
        handler: (id: Hex, why: K) => void,
    ): () => void {
        const stops = events.map((e) =>
            publicClient.watchContractEvent({
                address,
                abi,
                eventName: e.eventName,
                poll: true,
                pollingInterval,
                onError: (err) => report(`watch:${e.eventName}`, err),
                onLogs: (logs) => {
                    for (const entry of logs) {
                        // The ABI is a generic `Abi` here, so viem cannot narrow the args for us.
                        const args = ((entry as { args?: unknown }).args ?? {}) as Record<
                            string,
                            unknown
                        >;
                        const id = args[e.idKey] as Hex | undefined;
                        if (id === undefined) {
                            report(`decode:${e.eventName}`, new Error(JSON.stringify(args)));
                            continue;
                        }
                        handler(id, e.why);
                    }
                },
            }),
        );
        return () => {
            for (const stop of stops) stop();
        };
    }

    /**
     * Send a write, and do not return until the chain has answered.
     *
     * Serialized per address through `quadra-core`'s write lock. The relayer settles concurrently —
     * a burst of jobs reaching lifetimeEnd in one sweep is the normal case — and two concurrent
     * writes from one key take the same nonce, so one is silently dropped while the process
     * believes both landed.
     *
     * The locked region is simulate -> broadcast -> RECEIPT, deliberately. Releasing at broadcast
     * hands the next send a state that does not include this transaction, and it also means the
     * caller learns "submitted" instead of "settled" — which is the Flare reference's bug: its
     * relay returns true on broadcast, so a reverted settlement counts as done and is never retried.
     */
    async function send(
        label: string,
        target: Address,
        abi: Abi,
        functionName: string,
        args: readonly unknown[],
        value?: bigint,
    ): Promise<TxOutcome> {
        return withWriteLock(account.address, async () => {
            let hash: Hex | undefined;
            try {
                const { request } = await publicClient.simulateContract({
                    address: target,
                    abi,
                    functionName,
                    args: args as never,
                    account,
                    ...(value === undefined ? {} : { value }),
                });
                hash = await walletClient.writeContract(request as never);
                const receipt = await publicClient.waitForTransactionReceipt({
                    hash,
                    confirmations: config.confirmations ?? 1,
                    timeout: config.txTimeoutMs ?? DEFAULT_TX_TIMEOUT_MS,
                    pollingInterval,
                });
                if (receipt.status !== 'success') {
                    const message = `reverted on chain (tx ${hash})`;
                    report(label, new Error(message));
                    return { ok: false, kind: 'reverted_onchain', message, retryable: false, hash };
                }
                return { ok: true, hash, blockNumber: receipt.blockNumber };
            } catch (err) {
                report(label, err);
                // Before broadcast nothing left this process, so the normal rules apply. After
                // broadcast the transaction exists and may yet be mined.
                if (hash === undefined) return { ok: false, ...classifyTxError(err) };
                const detail = err instanceof Error ? err.message : String(err);
                return {
                    ok: false,
                    kind: 'unconfirmed',
                    message: `broadcast but unconfirmed (tx ${hash}): ${detail}`,
                    retryable: false,
                    hash,
                };
            }
        });
    }

    return {
        account: account.address,
        publicClient,

        async getJob(jobId) {
            const row = (await publicClient.readContract({
                address: config.jobEscrow,
                abi: jobEscrowAbi,
                functionName: 'jobs',
                args: [jobId],
            })) as readonly [
                Address,
                Address,
                Hex,
                bigint,
                bigint,
                bigint,
                boolean,
                boolean,
                boolean,
            ];
            return {
                user: row[0],
                agent: row[1],
                category: row[2],
                escrow: row[3],
                deliveryDeadline: row[4],
                lifetimeEnd: row[5],
                delivered: row[6],
                released: row[7],
                scored: row[8],
            };
        },

        async getCompetition(competitionId) {
            // Fifteen values back; the relayer reads seven of them by index. Positional decoding is
            // why `abis.ts` documents that `lifetimeSecs` and `params` were APPENDED rather than
            // inserted — an index that shifts decodes cleanly into the wrong field.
            const row = (await publicClient.readContract({
                address: config.sealedCompetition,
                abi: sealedCompetitionAbi,
                functionName: 'competitions',
                args: [competitionId],
            })) as readonly [
                string,
                Hex,
                number,
                bigint,
                bigint,
                bigint,
                bigint,
                bigint,
                bigint,
                boolean,
                boolean,
                boolean,
                Address,
                number,
                Hex,
            ];
            return {
                evaluatorId: row[0],
                category: row[1],
                resolveAt: row[7],
                exists: row[9],
                settled: row[10],
                cancelled: row[11],
                creator: row[12],
            };
        },

        activeTeeWallet: async () =>
            (await publicClient.readContract({
                address: config.teeRegistry,
                abi: teeRegistryAbi,
                functionName: 'activeTeeWallet',
            })) as Address,

        activeTeePublicKey: async () =>
            (await publicClient.readContract({
                address: config.teeRegistry,
                abi: teeRegistryAbi,
                functionName: 'activeTeePublicKey',
            })) as Hex,

        balance: () => publicClient.getBalance({ address: account.address }),
        blockNumber: () => publicClient.getBlockNumber(),

        async hasCode(address) {
            const code = await publicClient.getCode({ address });
            return code !== undefined && code !== '0x';
        },

        // Through the CHUNKED walker, never a raw range. Coston2's public RPC caps `eth_getLogs` at
        // 30 blocks and rejects anything wider outright — and this asks for thousands, so a direct
        // call fails every single time it matters.
        async recentDeliveredJobs(lookbackBlocks) {
            const head = await publicClient.getBlockNumber();
            const found = await getLogsChunked<DeliveredJob>({
                client: coreClient,
                fromBlock: floorFor(head, lookbackBlocks),
                toBlock: head,
                fetch: async (from, to) => {
                    const logs = await publicClient.getContractEvents({
                        address: config.jobEscrow,
                        abi: jobEscrowAbi,
                        eventName: 'Delivered',
                        fromBlock: from,
                        toBlock: to,
                    });
                    return logs
                        .map((log) =>
                            parseDelivered(
                                (log.args ?? {}) as Record<string, unknown>,
                                log.blockNumber,
                            ),
                        )
                        .filter((j): j is DeliveredJob => j !== undefined);
                },
            });
            // One entry per job. A re-delivery emits a second `Delivered` for the same id, and the
            // caller keys timers off this — two entries would arm the same job twice.
            const byId = new Map<Hex, DeliveredJob>();
            for (const job of found) byId.set(job.jobId, job);
            return [...byId.values()];
        },

        async recentCompetitions(lookbackBlocks) {
            const head = await publicClient.getBlockNumber();
            const found = await getLogsChunked<CreatedCompetition>({
                client: coreClient,
                fromBlock: floorFor(head, lookbackBlocks),
                toBlock: head,
                fetch: async (from, to) => {
                    const logs = await publicClient.getContractEvents({
                        address: config.sealedCompetition,
                        abi: sealedCompetitionAbi,
                        eventName: 'CompetitionCreated',
                        fromBlock: from,
                        toBlock: to,
                    });
                    return logs
                        .map((log) =>
                            parseCreated(
                                (log.args ?? {}) as Record<string, unknown>,
                                log.blockNumber,
                            ),
                        )
                        .filter((c): c is CreatedCompetition => c !== undefined);
                },
            });
            const byId = new Map<Hex, CreatedCompetition>();
            for (const c of found) byId.set(c.competitionId, c);
            return [...byId.values()];
        },

        onDelivered(handler) {
            return publicClient.watchContractEvent({
                address: config.jobEscrow,
                abi: jobEscrowAbi,
                eventName: 'Delivered',
                // Pinned rather than left to the transport: Coston2's public endpoint has
                // inconsistent filter support, and polling behaves identically everywhere.
                poll: true,
                pollingInterval,
                onError: (err) => report('watch:Delivered', err),
                onLogs: (logs) => {
                    for (const log of logs) {
                        const parsed = parseDelivered(
                            (log.args ?? {}) as Record<string, unknown>,
                            log.blockNumber,
                        );
                        if (parsed === undefined) {
                            report('decode:Delivered', new Error(JSON.stringify(log.args)));
                            continue;
                        }
                        handler(parsed);
                    }
                },
            });
        },

        onCompetitionCreated(handler) {
            return publicClient.watchContractEvent({
                address: config.sealedCompetition,
                abi: sealedCompetitionAbi,
                eventName: 'CompetitionCreated',
                poll: true,
                pollingInterval,
                onError: (err) => report('watch:CompetitionCreated', err),
                onLogs: (logs) => {
                    for (const log of logs) {
                        const parsed = parseCreated(
                            (log.args ?? {}) as Record<string, unknown>,
                            log.blockNumber,
                        );
                        if (parsed === undefined) {
                            report(
                                'decode:CompetitionCreated',
                                new Error(JSON.stringify(log.args)),
                            );
                            continue;
                        }
                        handler(parsed);
                    }
                },
            });
        },

        onJobFinished(handler) {
            // `JobNotDelivered` is the one that earns this watcher — but it is NOT terminal on its
            // own. A refund sets `scored = true` only when nothing was delivered; a delivered job
            // that is refunded anyway stays scorable and still owes a receipt. The relayer reads
            // the job before deciding, so the timer is cancelled for the first case and kept for
            // the second. See BUGS.md 42.
            return watchTerminal(
                config.jobEscrow,
                jobEscrowAbi,
                [
                    { eventName: 'JobScored', why: 'scored' as const, idKey: 'jobId' },
                    { eventName: 'JobNotDelivered', why: 'refunded' as const, idKey: 'jobId' },
                ],
                handler,
            );
        },

        onCompetitionFinished(handler) {
            return watchTerminal(
                config.sealedCompetition,
                sealedCompetitionAbi,
                [
                    { eventName: 'Settled', why: 'settled' as const, idKey: 'competitionId' },
                    { eventName: 'Cancelled', why: 'cancelled' as const, idKey: 'competitionId' },
                ],
                handler,
            );
        },

        send,
    };
}
