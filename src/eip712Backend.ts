/**
 * eip712Backend.ts — the live settlement path.
 *
 * Ask the enclave for a settlement it has already signed, and submit it. Three lines of work and
 * one line of trust: `JobEscrow.scoreJob` and `SealedCompetition.settle` recover the TEE signature
 * themselves and re-verify the FTSO Merkle proof themselves, so this process supplies bytes and
 * gas, and nothing it could do would change a score.
 *
 * A FRESH SETTLEMENT PER ATTEMPT, DELIBERATELY. Nothing is cached between tries. Caching would save
 * one HTTP call and cost correctness in the three cases that matter: a receipt older than the
 * oracle drift window reverts `StaleVotingRound`, a rotated enclave key reverts `BadTeeSignature`,
 * and a re-delivery moves the hash the receipt commits to. Re-asking makes all three self-healing,
 * and the engine is the cheap side of this system — the expensive side is a settlement that
 * reverts after the money is already escrowed.
 */

import type { Abi, Address } from 'viem';
import {
    PAYLOAD_ERRORS,
    PRECONDITION_ERRORS,
    STALE_ERRORS,
    TERMINAL_ERRORS,
    type AttemptResult,
    type SettlementBackend,
} from './backend.js';
import { jobEscrowAbi, sealedCompetitionAbi } from './abis.js';
import type { RelayerChain, TxOutcome } from './chain.js';
import { EngineRefusal, type EngineClient } from './engineClient.js';

export interface Eip712BackendDeps {
    readonly chain: RelayerChain;
    readonly engine: EngineClient;
    readonly jobEscrow: Address;
    readonly sealedCompetition: Address;
    readonly log?: (line: string) => void;
}

/**
 * Map an engine refusal onto an attempt result.
 *
 * This is the whole of the classification the Sui scheduler did with a regex over enclave prose,
 * and which it had to keep in sync by hand with a second copy in the competition engine. The
 * engine now names its own kinds and this switch is exhaustive over them.
 *
 * The `kind` a competition gets for `terminal` differs from a job's: a job that can never settle is
 * simply finished, while a competition that can never settle is still holding stakes, and the only
 * thing that frees them is a permissionless `cancel()` three days after `resolveAt`. That is a
 * decision for a person, so it is surfaced rather than performed.
 */
function fromRefusal(err: EngineRefusal, kind: 'job' | 'competition'): AttemptResult {
    switch (err.kind) {
        case 'too-early':
            // The normal first-attempt path: the oracle round covering the due instant has not
            // finalized, or the escrow has not been released yet. Free.
            return { done: false, retry: 'precondition', reason: `engine: ${err.message}` };
        case 'upstream':
        case 'unreachable':
            return { done: false, retry: 'attempt', reason: `engine: ${err.message}` };
        case 'terminal':
            return kind === 'competition'
                ? { done: true, outcome: 'needs_cancel', reason: err.message }
                : { done: true, outcome: 'already_terminal', reason: err.message };
        case 'unsupported':
            return { done: true, outcome: 'unsupported', reason: err.message };
        case 'not-found':
            // The engine cannot see a subject we discovered on chain. That is a configuration
            // mismatch — most often its FROM_BLOCK is above the subject's block — and retrying
            // cannot fix it, so it stops here and says so loudly rather than spending a budget.
            return {
                done: true,
                outcome: 'payload_bug',
                reason: `engine does not know this subject (check its FROM_BLOCK and addresses): ${err.message}`,
            };
        case 'unauthorized':
            return {
                done: true,
                outcome: 'paused',
                reason: `engine rejected our token: ${err.message}`,
            };
    }
}

/** Map a failed write onto an attempt result, branching on the contract's own error name. */
function fromTxFailure(out: Extract<TxOutcome, { ok: false }>): AttemptResult {
    const name = out.errorName;

    if (name !== undefined) {
        if (TERMINAL_ERRORS.has(name)) {
            return { done: true, outcome: 'already_terminal', reason: name };
        }
        if (PRECONDITION_ERRORS.has(name)) {
            // Our clock ran ahead of the chain's, or the intake engine has not released yet.
            return { done: false, retry: 'precondition', reason: `chain: ${name}` };
        }
        if (name === 'TeeRevoked') {
            // Deliberate: an operator called revokeTee to pause settlement, or no TEE has ever been
            // bound. Either way nothing settles until that changes, so this is a global pause and
            // not a per-item failure to retry.
            return { done: true, outcome: 'paused', reason: 'TeeRevoked' };
        }
        if (PAYLOAD_ERRORS.has(name)) {
            return { done: true, outcome: 'payload_bug', reason: name };
        }
        if (STALE_ERRORS.has(name)) {
            // Retryable, but only because the next attempt asks the engine for a fresh settlement.
            return { done: false, retry: 'attempt', reason: `stale settlement: ${name}` };
        }
        return { done: false, retry: 'attempt', reason: `reverted: ${name}` };
    }

    if (out.kind === 'insufficient_funds') {
        return { done: true, outcome: 'paused', reason: 'relayer wallet is out of gas' };
    }
    if (out.kind === 'unconfirmed') {
        // Broadcast and never confirmed. Re-sending is how the same settlement is paid for twice;
        // the next attempt's chain pre-read will usually find it landed after all.
        return { done: false, retry: 'attempt', reason: out.message };
    }
    return { done: false, retry: out.retryable ? 'attempt' : 'precondition', reason: out.message };
}

export function makeEip712Backend(deps: Eip712BackendDeps): SettlementBackend {
    const log = deps.log ?? ((): void => {});

    async function submit(
        label: string,
        target: Address,
        abi: Abi,
        functionName: 'scoreJob' | 'settle',
        args: readonly unknown[],
    ): Promise<AttemptResult> {
        const out = await deps.chain.send(label, target, abi, functionName, args);
        if (!out.ok) return fromTxFailure(out);
        log(`[relayer] ${label} relayed (tx ${out.hash})`);
        return { done: true, outcome: 'relayed', txHash: out.hash };
    }

    return {
        mode: 'eip712',

        async preflight() {
            // The engine must be reachable and agree about which chain it is on. A relayer pointed
            // at an engine configured for a different deployment produces settlements that revert
            // BadTeeSignature forever, with nothing in either log saying why.
            const health = await deps.engine.health();
            if (health.chainId !== undefined) {
                log(
                    `[relayer] engine at ${deps.engine.baseUrl} is on chain ${health.chainId}, binding=${health.binding ?? 'unknown'}`,
                );
            }
            if (health.binding !== undefined && health.binding !== 'bound') {
                log(
                    `[relayer] WARNING engine binding is "${health.binding}": settlements will revert until the enclave key is registered. See keyWatch.`,
                );
            }
        },

        async scoreJob(jobId) {
            try {
                const args = await deps.engine.scoreJob(jobId);
                return await submit(
                    `job ${jobId}`,
                    deps.jobEscrow,
                    jobEscrowAbi as Abi,
                    'scoreJob',
                    args,
                );
            } catch (err) {
                if (err instanceof EngineRefusal) return fromRefusal(err, 'job');
                throw err;
            }
        },

        async settleCompetition(competitionId) {
            try {
                const args = await deps.engine.settleCompetition(competitionId);
                return await submit(
                    `competition ${competitionId}`,
                    deps.sealedCompetition,
                    sealedCompetitionAbi as Abi,
                    'settle',
                    args,
                );
            } catch (err) {
                if (err instanceof EngineRefusal) return fromRefusal(err, 'competition');
                throw err;
            }
        },
    };
}
