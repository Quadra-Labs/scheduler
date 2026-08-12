/**
 * config.ts — the whole environment contract, in one place.
 *
 * Three rules, two inherited from the Sui version's mistakes and one forced by this repo's charter:
 *
 *   1. **Report everything wrong at once.** The Sui loader threw on the first absent variable, so an
 *      operator with four unset settings found out about one per restart. This returns the complete
 *      list, and counts a malformed number as a problem rather than silently substituting a default:
 *      a `RELAYER_POLL_MS` of `3o00` parses to NaN, which `setInterval` treats as 1ms and turns into
 *      a permanent hammering of a rate-limited public RPC.
 *   2. **The private key is never echoed.** It is reported by NAME when missing or malformed and
 *      never by value.
 *   3. **Mode-conditional requiredness.** `SETTLEMENT_MODE=fcc` needs settings that eip712 does not,
 *      and the FCC router is not deployed. Demanding them unconditionally would make the working
 *      path un-runnable to satisfy a dormant one; not demanding them at all would defer the failure
 *      to the first due job. So they are required exactly when the mode selects them.
 *
 * Addresses come from `contracts/deployments/<chainId>.json` when it is reachable, so a redeploy
 * needs no config change. An explicit environment variable always wins over the file.
 *
 * `LOG_CHUNK_BLOCKS` is the one variable this package's behaviour depends on that is not read here:
 * it is consumed inside `quadra-core`'s `logChunkSize()`. It is documented in `.env.example` for
 * that reason, following the same exception the intake engine records.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeployment, type Deployment } from 'quadra-core/deployments';
import type { Address, Hex } from 'viem';
import { loadDotEnv } from './dotenv.js';

export type SettlementMode = 'eip712' | 'fcc';

export interface RelayerConfig {
    // --- chain -----------------------------------------------------------------------------------
    readonly rpcUrl: string;
    readonly chainId: number;
    readonly jobEscrow: Address;
    readonly sealedCompetition: Address;
    readonly teeRegistry: Address;
    /** Pays gas and nothing else. Every settlement carries its own TEE signature. */
    readonly privateKey: Hex;
    /** Discovery floor. Below the deploy block is slow; above it hides events silently. */
    readonly fromBlock: bigint;
    readonly rpcTimeoutMs: number;
    readonly txTimeoutMs: number;

    // --- settlement ------------------------------------------------------------------------------
    readonly mode: SettlementMode;

    // --- the evaluation engine (the TEE) ---------------------------------------------------------
    readonly engineUrl: string;
    /** Sent as `x-intake-token`. Unset means the engine is unauthenticated. */
    readonly engineToken: string | undefined;
    readonly engineTimeoutMs: number;

    // --- the competition index (discovery only, never settlement) --------------------------------
    /**
     * `competition-engine`'s base URL, or undefined to discover competitions by chain scan alone.
     *
     * Unset is legal and is the pre-existing behaviour, but it carries a horizon: a competition
     * resolving further out than `reconcileLookbackBlocks` is held only by an in-memory timer and
     * is settled by nothing after a restart. See `indexClient.ts` and BUGS.md 43.
     */
    readonly competitionEngineUrl: string | undefined;
    readonly competitionEngineTimeoutMs: number;

    // --- scheduling ------------------------------------------------------------------------------
    readonly settleDelaySecs: number;
    readonly settleRetrySecs: number;
    readonly settleMaxAttempts: number;
    readonly pollMs: number;
    readonly reconcileLookbackBlocks: bigint;
    readonly reconcileIntervalSecs: number;

    // --- serving ---------------------------------------------------------------------------------
    readonly port: number;
    readonly ipv4Only: boolean;

    // --- fcc mode only ---------------------------------------------------------------------------
    readonly instructionSender: Address | undefined;
    readonly proxyUrl: string | undefined;
    readonly instructionFeeWei: bigint;
    readonly resultTimeoutSecs: number;
    readonly proxyTimeoutMs: number;

    // --- keyWatch --------------------------------------------------------------------------------
    readonly keyWatch: KeyWatchConfig;
}

export interface KeyWatchConfig {
    readonly enabled: boolean;
    readonly intervalSecs: number;
    /** Consecutive bad polls before acting. The rate limiter that survives a crash-looping enclave. */
    readonly confirmPolls: number;
    readonly minRegisterIntervalSecs: number;
    readonly allowPublicTeeUrl: boolean;
    readonly healthTimeoutMs: number;
}

export type ConfigResult =
    | { readonly ok: true; readonly config: RelayerConfig; readonly source: ConfigSource }
    | { readonly ok: false; readonly problems: readonly string[] };

export interface ConfigSource {
    readonly deploymentFile: boolean;
    readonly chainId: number;
}

const DEFAULT_RPC = 'https://coston2-api.flare.network/ext/C/rpc';
const DEFAULT_ENGINE_URL = 'http://127.0.0.1:3000';

/**
 * Where a `.env` may live, nearest first.
 *
 * The house convention is one file beside the sibling checkouts configuring all ten repos, so the
 * parent-of-siblings candidate is not a fallback — it is the normal case. Note what is NOT here:
 * the Sui version read `../../data/.env`, a specific sibling's private file, because Walrus
 * pointers and Seal keys were shared with the data layer. Nothing is shared that way any more.
 */
export function envSearchPaths(): readonly string[] {
    const here = fileURLToPath(new URL('.', import.meta.url));
    return [
        join(process.cwd(), '.env'),
        join(here, '..', '.env'),
        join(here, '..', '..', '.env'),
        join(homedir(), '.quadra', '.env'),
    ];
}

function env(name: string): string {
    return (process.env[name] ?? '').trim();
}

export function loadRelayerConfig(): ConfigResult {
    loadDotEnv(envSearchPaths());

    const problems: string[] = [];

    /** A positive, finite number, or a recorded problem. Never a silent fallback for a typo. */
    function num(name: string, fallback: number): number {
        const raw = env(name);
        if (raw.length === 0) return fallback;
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) {
            problems.push(`${name} must be a positive number (got "${raw}")`);
            return fallback;
        }
        return n;
    }

    function bigintOf(name: string, fallback: bigint, allowZero = false): bigint {
        const raw = env(name);
        if (raw.length === 0) return fallback;
        try {
            const n = BigInt(raw);
            if (n < 0n || (n === 0n && !allowZero)) throw new Error('not positive');
            return n;
        } catch {
            problems.push(`${name} must be a positive integer (got "${raw}")`);
            return fallback;
        }
    }

    function bool(name: string, fallback: boolean): boolean {
        const raw = env(name).toLowerCase();
        if (raw.length === 0) return fallback;
        if (raw === 'true' || raw === '1' || raw === 'yes') return true;
        if (raw === 'false' || raw === '0' || raw === 'no') return false;
        problems.push(`${name} must be true or false (got "${raw}")`);
        return fallback;
    }

    const chainId = num('CHAIN_ID', 114);
    const deployed: Deployment | undefined = loadDeployment(chainId);

    /** An address from the environment, else the deployment file, else a named problem. */
    function address(name: string, fromFile: string | undefined): Address {
        const raw = env(name) || (fromFile ?? '');
        if (raw.length === 0) {
            problems.push(
                `${name} is not set and contracts/deployments/${chainId}.json was not reachable`,
            );
        } else if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
            problems.push(`${name} must be a 0x-prefixed 20-byte address (got "${raw}")`);
        }
        return raw as Address;
    }

    const modeRaw = env('SETTLEMENT_MODE').toLowerCase() || 'eip712';
    if (modeRaw !== 'eip712' && modeRaw !== 'fcc') {
        problems.push(`SETTLEMENT_MODE must be eip712 or fcc (got "${modeRaw}")`);
    }
    const mode: SettlementMode = modeRaw === 'fcc' ? 'fcc' : 'eip712';

    // Reported by name only, never by value — this is the one secret the process holds, and unlike
    // the intake key or the TEE key it grants nothing but the ability to pay gas.
    const privateKey = env('RELAYER_PRIVATE_KEY');
    if (privateKey.length === 0) {
        problems.push('RELAYER_PRIVATE_KEY is not set');
    } else if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
        problems.push('RELAYER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key');
    }

    // Required rather than defaulted to 0. A zero floor means every boot scan walks the whole chain
    // 30 blocks at a time and is rate-limited long before it finishes, which presents as a relayer
    // that starts, logs nothing, and settles nothing.
    const fromBlockRaw = env('FROM_BLOCK');
    if (fromBlockRaw.length === 0) {
        problems.push(
            'FROM_BLOCK is not set (the deployments file carries no fromBlock, so it cannot be inferred)',
        );
    }
    const fromBlock = bigintOf('FROM_BLOCK', 0n, true);

    // fcc-only settings, demanded only when that mode is selected.
    const instructionSenderRaw =
        env('INSTRUCTION_SENDER') || (deployed?.evaluationInstructionSender ?? '');
    const proxyUrlRaw = env('EXT_PROXY_URL');
    if (mode === 'fcc') {
        if (instructionSenderRaw.length === 0) {
            problems.push(
                'INSTRUCTION_SENDER is required for SETTLEMENT_MODE=fcc and the deployments file has none ' +
                    '(the EvaluationInstructionSender is not deployed on Coston2 yet)',
            );
        }
        if (proxyUrlRaw.length === 0) {
            problems.push('EXT_PROXY_URL is required for SETTLEMENT_MODE=fcc');
        }
    }

    const config: RelayerConfig = {
        rpcUrl: env('CHAIN_RPC_URL') || DEFAULT_RPC,
        chainId,
        jobEscrow: address('JOB_ESCROW', deployed?.jobEscrow),
        sealedCompetition: address('SEALED_COMPETITION', deployed?.sealedCompetition),
        teeRegistry: address('TEE_REGISTRY', deployed?.teeRegistry),
        privateKey: privateKey as Hex,
        fromBlock,
        rpcTimeoutMs: num('RPC_TIMEOUT_MS', 10_000),
        txTimeoutMs: num('TX_TIMEOUT_MS', 120_000),

        mode,

        engineUrl: (env('ENGINE_URL') || DEFAULT_ENGINE_URL).replace(/\/+$/, ''),
        engineToken: env('ENGINE_TOKEN') || undefined,
        engineTimeoutMs: num('ENGINE_TIMEOUT_MS', 30_000),

        // OPTIONAL, and absent is not a problem — it degrades to the bounded chain scan, which is
        // what this process did before it existed. Setting it removes the discovery horizon
        // described in `indexClient.ts`: the index scans from the deploy block, so a competition
        // resolving further out than RECONCILE_LOOKBACK_BLOCKS survives a restart. (BUGS.md 43.)
        competitionEngineUrl:
            (env('COMPETITION_ENGINE_URL') || '').replace(/\/+$/, '') || undefined,
        competitionEngineTimeoutMs: num('COMPETITION_ENGINE_TIMEOUT_MS', 10_000),

        settleDelaySecs: num('SETTLE_DELAY_SECS', 150),
        settleRetrySecs: num('SETTLE_RETRY_SECS', 20),
        settleMaxAttempts: num('SETTLE_MAX_ATTEMPTS', 30),
        pollMs: num('RELAYER_POLL_MS', 3_000),
        reconcileLookbackBlocks: bigintOf('RECONCILE_LOOKBACK_BLOCKS', 5_000n),
        reconcileIntervalSecs: num('RECONCILE_INTERVAL_SECS', 600),

        port: num('RELAYER_PORT', 4_099),
        ipv4Only: bool('RELAYER_IPV4_ONLY', true),

        instructionSender:
            instructionSenderRaw.length > 0 ? (instructionSenderRaw as Address) : undefined,
        proxyUrl: proxyUrlRaw.length > 0 ? proxyUrlRaw.replace(/\/+$/, '') : undefined,
        instructionFeeWei: bigintOf('INSTRUCTION_FEE_WEI', 1_000_000_000_000_000n),
        resultTimeoutSecs: num('RESULT_TIMEOUT_SECS', 300),
        proxyTimeoutMs: num('PROXY_TIMEOUT_MS', 15_000),

        keyWatch: {
            enabled: bool('KEYWATCH_ENABLED', false),
            intervalSecs: num('KEYWATCH_INTERVAL_SECS', 60),
            confirmPolls: num('KEYWATCH_CONFIRM_POLLS', 3),
            minRegisterIntervalSecs: num('KEYWATCH_MIN_REGISTER_INTERVAL_SECS', 900),
            allowPublicTeeUrl: bool('KEYWATCH_ALLOW_PUBLIC_TEE_URL', false),
            healthTimeoutMs: num('TEE_HEALTH_TIMEOUT_MS', 5_000),
        },
    };

    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, config, source: { deploymentFile: deployed !== undefined, chainId } };
}

/** A human-readable explanation of a failed load, for a process that is about to exit. */
export function explainProblems(problems: readonly string[], chainId: number): string {
    return [
        `quadra-scheduler: ${problems.length} configuration problem${problems.length === 1 ? '' : 's'}:`,
        ...problems.map((p) => `  - ${p}`),
        '',
        'Set them in the environment, or in a .env at one of:',
        ...envSearchPaths().map((p) => `  ${p}`),
        '',
        `Contract addresses are read from contracts/deployments/${chainId}.json when it is`,
        'reachable, so a redeploy normally needs no config change at all. FROM_BLOCK is the',
        'exception: the deployments file does not carry it, so it must be set by hand.',
    ].join('\n');
}
