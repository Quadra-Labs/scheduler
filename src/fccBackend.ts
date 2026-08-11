/**
 * fccBackend.ts — the Flare Confidential Compute settlement path. DORMANT.
 *
 * WHY IT IS HERE AND NOT RUNNING. `contracts/deployments/114.json` carries
 * `"evaluationInstructionSender": ""`: the router this path needs is written and tested but not
 * deployed, blocked on external Flare lead time (Coston2 indexer credentials and a named tunnel).
 * `preflight()` refuses this mode with the exact bootstrap ordering rather than letting a relayer
 * start and fail one instruction at a time.
 *
 * THE SHAPE, because it is what a later implementer will get wrong under time pressure: pay for an
 * on-chain instruction, poll a proxy until the enclave answers, relay the answer verbatim. The
 * relayer inspects the signature at no point — the CONTRACT recovers it — which is the same claim
 * the EIP-712 path makes, reached differently.
 *
 * FIVE DEFECTS OF THE FLARE REFERENCE ARE FIXED HERE, and each one costs real money:
 *
 *   1. An instruction id is CACHED per subject, so a retry resumes polling the instruction already
 *      paid for instead of buying a second one. A restart loses the cache, which costs a fee and
 *      never integrity — the settlement guards make a duplicate relay a no-op.
 *   2. A status-0 answer is CLASSIFIED by the `kind: ` prefix the enclave encodes, so `terminal`
 *      and `unsupported` stop immediately. The reference retries any status 0 up to thirty times,
 *      paying a fee each time, against an answer that cannot change.
 *   3. The relay waits for its RECEIPT (shared `chain.send`). The reference returns true on
 *      broadcast, so a reverted relay counts as success and is never retried.
 *   4. Watchers, retried reconcile and dedupe come from the shared orchestrator, which the
 *      reference's FCC half lacks entirely.
 *   5. `awaitResult` has its own deadline, decoupled from the attempt budget.
 *
 * `releaseIfValid` is ported and NEVER ARMED. Escrow release belongs to the intake engine, whose
 * address `JobEscrow.intake` names and whose `NotIntake` guard would reject us anyway on the
 * legacy path. Under FCC the ownership question is genuinely open — `releasePaymentFromTee` is
 * permissionless — but two processes racing to release burns gas on `AlreadyReleased` reverts, so
 * it stays unwired until somebody decides.
 */

import type { Abi, Address, Hex } from 'viem';
import type { AttemptResult, SettlementBackend } from './backend.js';
import { evaluationSenderAbi, jobEscrowFccAbi, sealedCompetitionFccAbi } from './abis.js';
import type { RelayerChain } from './chain.js';
import { ProxyClient, type ActionResponse } from './proxy.js';

export interface FccBackendDeps {
    readonly chain: RelayerChain;
    readonly jobEscrow: Address;
    readonly sealedCompetition: Address;
    readonly instructionSender: Address | undefined;
    readonly proxyUrl: string | undefined;
    readonly instructionFeeWei: bigint;
    readonly resultTimeoutSecs: number;
    readonly pollIntervalSecs: number;
    readonly proxyTimeoutMs: number;
    readonly log?: (line: string) => void;
}

type Verb = 'requestValidate' | 'requestScoreJob' | 'requestSettleCompetition';

/**
 * Classify an enclave refusal carried in a status-0 result's log.
 *
 * The enclave prefixes its single error string with `kind: ` (`evaluation-engine/src/errors.ts`
 * `encodeFailure`), which is the FCC surface's version of the `{error, kind}` the HTTP surface
 * returns. Decoding it here is what keeps the two paths' retry policies identical instead of the
 * FCC one degenerating into "retry everything thirty times".
 */
function decodeFailureKind(text: string): string | undefined {
    const head = text.slice(0, text.indexOf(':'));
    return ['not-found', 'too-early', 'terminal', 'unsupported', 'upstream'].includes(head)
        ? head
        : undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nowSecs = (): number => Math.floor(Date.now() / 1000);

export function makeFccBackend(deps: FccBackendDeps): SettlementBackend {
    const log = deps.log ?? ((): void => {});
    const proxy =
        deps.proxyUrl === undefined
            ? undefined
            : new ProxyClient(deps.proxyUrl, deps.proxyTimeoutMs);

    /** subjectId+verb -> the instruction we already paid for. Losing it costs a fee, not integrity. */
    const inflightInstruction = new Map<string, Hex>();

    /**
     * Send an instruction and dig its id out of the receipt.
     *
     * The id comes from the `EvaluationRequested` log rather than the call's return value because a
     * state-changing call's return value is not available to an external sender. All three of the
     * event's parameters are indexed, so the id is `topics[1]`.
     */
    async function request(verb: Verb, subjectId: Hex): Promise<Hex> {
        if (deps.instructionSender === undefined)
            throw new Error('no instruction sender configured');
        const out = await deps.chain.send(
            `${verb} ${subjectId}`,
            deps.instructionSender,
            evaluationSenderAbi as Abi,
            verb,
            [subjectId],
            deps.instructionFeeWei,
        );
        if (!out.ok) throw new Error(out.errorName ?? out.message);

        const receipt = await deps.chain.publicClient.getTransactionReceipt({ hash: out.hash });
        for (const entry of receipt.logs) {
            if (entry.address.toLowerCase() !== deps.instructionSender.toLowerCase()) continue;
            const id = entry.topics[1];
            if (entry.topics.length === 4 && id !== undefined) return id;
        }
        throw new Error(`${verb}: no EvaluationRequested event in tx ${out.hash}`);
    }

    /** Poll until the enclave answers or the deadline passes. Its own budget, not the caller's. */
    async function awaitResult(instructionId: Hex): Promise<ActionResponse | undefined> {
        if (proxy === undefined) throw new Error('no proxy configured');
        const deadline = nowSecs() + deps.resultTimeoutSecs;
        for (;;) {
            const res = await proxy.result(instructionId);
            if (res !== undefined) return res;
            if (nowSecs() >= deadline) return undefined;
            await sleep(deps.pollIntervalSecs * 1000);
        }
    }

    /** One request -> poll -> relay cycle. */
    async function cycle(
        verb: Verb,
        subjectId: Hex,
        target: Address,
        abi: Abi,
        functionName: string,
    ): Promise<AttemptResult> {
        const cacheKey = `${verb}:${subjectId}`;
        let instructionId = inflightInstruction.get(cacheKey);
        if (instructionId === undefined) {
            instructionId = await request(verb, subjectId);
            inflightInstruction.set(cacheKey, instructionId);
        }

        const res = await awaitResult(instructionId);
        if (res === undefined) {
            // Keep the id: the next attempt resumes polling rather than paying again.
            return {
                done: true,
                outcome: 'no_result',
                reason: `no answer for instruction ${instructionId} within ${deps.resultTimeoutSecs}s`,
            };
        }

        // Answered, one way or another. The instruction is spent either way.
        inflightInstruction.delete(cacheKey);

        if (res.result.status !== 1) {
            // A status-0 result is the enclave saying it could not answer. NOT relayable: the
            // contracts reject any non-success status, so submitting it would burn gas on a revert.
            const detail = res.result.log ?? 'no log';
            const kind = decodeFailureKind(detail);
            if (kind === 'too-early') {
                return { done: false, retry: 'precondition', reason: `enclave: ${detail}` };
            }
            if (kind === 'upstream') {
                return { done: false, retry: 'attempt', reason: `enclave: ${detail}` };
            }
            if (kind === 'unsupported') {
                return { done: true, outcome: 'unsupported', reason: detail };
            }
            if (kind === 'terminal' || kind === 'not-found') {
                return { done: true, outcome: 'already_terminal', reason: detail };
            }
            return { done: true, outcome: 'instruction_failed', reason: detail };
        }

        // Forwarded verbatim, in the order every *FromTee entrypoint declares.
        const out = await deps.chain.send(`relay ${subjectId}`, target, abi, functionName, [
            res.result.data,
            res.result.id,
            res.result.submissionTag,
            res.result.status,
            res.signature,
        ]);
        if (!out.ok) {
            if (out.errorName === 'ActionIdConsumed') {
                return { done: true, outcome: 'already_terminal', reason: 'ActionIdConsumed' };
            }
            return { done: true, outcome: 'relay_reverted', reason: out.errorName ?? out.message };
        }
        log(`[relayer] ${subjectId} relayed via TEE instruction (tx ${out.hash})`);
        return { done: true, outcome: 'relayed', txHash: out.hash };
    }

    return {
        mode: 'fcc',

        async preflight() {
            if (deps.instructionSender === undefined || deps.proxyUrl === undefined) {
                throw new Error(
                    'SETTLEMENT_MODE=fcc needs INSTRUCTION_SENDER and EXT_PROXY_URL, and the ' +
                        'EvaluationInstructionSender is not deployed on Coston2 yet ' +
                        '(deployments/114.json carries an empty evaluationInstructionSender).\n' +
                        'Use SETTLEMENT_MODE=eip712, which is the live path.',
                );
            }
            if (!(await deps.chain.hasCode(deps.instructionSender))) {
                throw new Error(
                    `INSTRUCTION_SENDER ${deps.instructionSender} has no bytecode on this chain.`,
                );
            }

            // Until `setExtensionId()` has run, every request reverts `ExtensionIdNotSet` — a
            // failure that presents downstream as a generic tx error nobody can trace back.
            const extensionId = (await deps.chain.publicClient.readContract({
                address: deps.instructionSender,
                abi: evaluationSenderAbi,
                functionName: 'extensionIdOrZero',
            })) as bigint;
            if (extensionId === 0n) {
                throw new Error(
                    [
                        `EvaluationInstructionSender ${deps.instructionSender} has no extension id yet, so every`,
                        'instruction would revert ExtensionIdNotSet. The bootstrap order is:',
                        '  1. deploy the sender (script/DeployFcc.s.sol)',
                        "  2. run the scaffold's register-extension against that address",
                        '  3. call setExtensionId() on the sender (permissionless, set-once)',
                        '  4. allow-tee-version, then set-governance, then register-tee',
                        '  5. TeeRegistry.registerFccTee',
                    ].join('\n'),
                );
            }

            // A single proxy URL against a router that picks a machine at random: with more than
            // one machine registered for the extension, an answer can land on a proxy we never ask,
            // and that presents as a `no_result` indistinguishable from a dead enclave.
            const info = await proxy?.info();
            log(
                `[relayer] fcc mode: extension ${extensionId}, proxy ${deps.proxyUrl}` +
                    `${info?.machineData?.codeHash === undefined ? '' : `, codeHash ${info.machineData.codeHash}`}`,
            );
            log(
                '[relayer] fcc assumes ONE registered TEE machine: instructions are routed to a random ' +
                    'machine and only this proxy is polled.',
            );
        },

        scoreJob: (jobId) =>
            cycle(
                'requestScoreJob',
                jobId,
                deps.jobEscrow,
                jobEscrowFccAbi as Abi,
                'scoreJobFromTee',
            ),

        settleCompetition: (competitionId) =>
            cycle(
                'requestSettleCompetition',
                competitionId,
                deps.sealedCompetition,
                sealedCompetitionFccAbi as Abi,
                'settleFromTee',
            ),
    };
}

/**
 * Escrow release through an on-chain VALIDATE instruction. NEVER ARMED — see the file header.
 *
 * Kept as a named export so the shape survives and nobody re-derives it from the reference, and so
 * a future decision about FCC-mode release ownership starts from working code rather than a blank
 * file. Wiring this up while the intake engine also releases means two processes racing, and the
 * loser pays gas for an `AlreadyReleased` revert every time.
 */
export function releaseIfValidUnwired(): never {
    throw new Error(
        'releaseIfValid is deliberately unwired: escrow release belongs to the intake engine. ' +
            'Enabling it here requires deciding which of the two owns release, and disabling the other.',
    );
}
