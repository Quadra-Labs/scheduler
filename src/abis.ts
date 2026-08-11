/**
 * abis.ts — the contract surface the relayer touches.
 *
 * Human-readable signatures rather than the JSON artifacts, matching `data/src/chain/abis.ts`,
 * `data/packages/verify/src/abis.ts`, `agent/app/src/chain/abis.ts` and
 * `evaluation-engine/src/chain/abis.ts` so all five can be compared by eye. This is the FIFTH
 * hand-written copy in the system and it inherits that exposure in the worst place:
 * `contracts/script/abi.sh --check` proves `contracts/abi/*.json` still matches the Solidity, and
 * nothing proves these fragments match the artifacts. `test/abi-check.ts` closes that gap locally.
 *
 * This repo is the one that SUBMITS the settlement tuples, so a positional drift here does not
 * produce a type error or a decode warning — it produces a reasonless revert, on chain, after the
 * enclave has already done the work. Both write signatures below are transcribed from the Solidity
 * and carry a line reference; re-read the source rather than the artifact when changing them, since
 * the artifact regenerates silently.
 *
 * The relayer never calls `deliver`, `submitSealed`, `releasePayment` or `refundNotDelivered`. The
 * first two are the agent's; the last two belong exclusively to the intake engine, whose address
 * `JobEscrow.intake` names — a release attempted from here reverts `NotIntake`. They are absent
 * rather than commented out, so nobody wires them up by autocomplete.
 */

import { parseAbi } from 'viem';

export const jobEscrowAbi = parseAbi([
    // --- reads ---
    // NINE fields, positional. `lifetimeEnd` is the due time this whole process is built around,
    // and it is NOT in the `Delivered` event, so discovery always costs this read.
    'function jobs(bytes32) view returns (address user, address agent, bytes32 category, uint256 escrow, uint64 deliveryDeadline, uint64 lifetimeEnd, bool delivered, bool released, bool scored)',
    'function deliveredHash(bytes32) view returns (bytes32)',
    'function scoredReceiptHash(bytes32) view returns (bytes32)',
    'function intake() view returns (address)',

    // --- the write. JobEscrow.sol:382-390. ---
    //
    // PERMISSIONLESS: authority is the TEE signature inside `signature`, never `msg.sender`. That is
    // the whole trust claim of this repo — anyone can relay this call, and a hostile relayer's only
    // power is to decline.
    //
    // `score` is uint8 here and uint64 in SealedCompetition's EntryInput. They are genuinely
    // different types, not a transcription slip: a job carries a [0,100] score, a competition entry
    // carries a performance metric around 1e6.
    'function scoreJob(bytes32 jobId, bytes32 receiptHash, uint8 score, uint256 groundTruthValue, bytes signature, FeedDataWithProof proof, bytes receipt)',

    // --- events ---
    'event JobPaid(bytes32 indexed jobId, address indexed user, address indexed agent, string evaluatorId, uint256 cost, uint64 deliveryDeadline, uint64 lifetimeEnd, bytes userPubKey, bytes params)',
    'event Delivered(bytes32 indexed jobId, address indexed agent, bytes32 ciphertextHash)',
    // The two terminal signals. `JobNotDelivered` is the one that matters most here: a refund sets
    // `scored = true`, so a job that was refunded can never be scored and an armed timer for it is
    // pure waste. Watching for it cancels the timer instead of discovering it as a revert.
    'event JobScored(bytes32 indexed jobId, address indexed agent, uint8 score, bytes32 receiptHash)',
    'event JobNotDelivered(bytes32 indexed jobId, address indexed agent, address indexed user, uint256 refundAmount)',

    // --- struct definitions used by the write above ---
    'struct FeedData { uint32 votingRoundId; bytes21 id; int32 value; uint16 turnoutBPS; int8 decimals; }',
    'struct FeedDataWithProof { bytes32[] proof; FeedData body; }',
]);

export const sealedCompetitionAbi = parseAbi([
    // --- reads ---
    // FIFTEEN fields. Existence is `exists`, never `resolveAt != 0`: the Flare reference used that
    // sentinel and it read a funded competition as nonexistent. `lifetimeSecs` and `params` are
    // APPENDED (after `creator`, and after the auto-getter omits `splitPct`), so every index that
    // already existed still points at the same field.
    'function competitions(bytes32) view returns (string evaluatorId, bytes32 category, uint8 kind, uint256 stake, uint256 seedPrize, uint256 stakedTotal, uint256 prizePool, uint64 resolveAt, uint64 threshold, bool exists, bool settled, bool cancelled, address creator, uint32 lifetimeSecs, bytes params)',
    'function settledReceiptHash(bytes32) view returns (bytes32)',

    // --- the write. SealedCompetition.sol:480-489. ---
    //
    // NOTE `proofs` is NOT adjacent to `groundTruthValues`: `entries` and `signature` sit between
    // them. That is the detail a hand-built tuple gets wrong, and it is why `engineClient.ts`
    // rebuilds this order from one place with a comment naming
    // `evaluation-engine/src/settlement.ts::competitionSettleArgs` as the source of truth.
    'function settle(bytes32 competitionId, bytes32 receiptHash, bytes21[] feedIds, uint256[] groundTruthValues, EntryInput[] entries, bytes signature, FeedDataWithProof[] proofs, bytes receipt)',

    // --- events ---
    // `resolveAt` is carried IN the event, so a competition timer can be armed straight off the log
    // with no follow-up read. Jobs are not so lucky.
    'event CompetitionCreated(bytes32 indexed competitionId, string evaluatorId, uint8 kind, uint256 stake, uint256 seedPrize, uint64 resolveAt, uint64 threshold, address indexed creator, uint32 lifetimeSecs, bytes params)',
    'event Settled(bytes32 indexed competitionId, bytes32 receiptHash, uint256 winners, uint256 totalPaid)',
    'event Cancelled(bytes32 indexed competitionId, uint256 refunded)',

    'struct FeedData { uint32 votingRoundId; bytes21 id; int32 value; uint16 turnoutBPS; int8 decimals; }',
    'struct FeedDataWithProof { bytes32[] proof; FeedData body; }',
    'struct EntryInput { address agent; uint64 score; }',
]);

export const teeRegistryAbi = parseAbi([
    // Zero means no TEE is bound, which both markets turn into a `TeeRevoked` revert BEFORE they
    // look at a signature. The relayer reads it so a deliberate pause is reported as a pause rather
    // than discovered as a settlement failure.
    'function activeTeeWallet() view returns (address)',
    // A public `bytes` state variable, so the generated getter takes NO arguments.
    'function activeTeePublicKey() view returns (bytes)',
    'function expectedImageDigest() view returns (string)',

    // PERMISSIONLESS, and the only write this process makes that is not a settlement. The
    // credential is the attestation token, not `msg.sender` — which is exactly why the supervisor
    // can live out here holding a funded key while the enclave holds none. See keyWatch.ts.
    'function register(bytes header, bytes payload, bytes signature, address teeWallet, bytes teePublicKey)',

    'event TeeRegistered(address indexed teeWallet, string imageDigest)',
    'event TeeRevoked(address indexed previousWallet)',
]);

/**
 * `EvaluationInstructionSender` and the two `*FromTee` entrypoints — the FCC path.
 *
 * DORMANT. `contracts/deployments/114.json` carries `"evaluationInstructionSender": ""`, so there
 * is no deployed router and `SETTLEMENT_MODE=fcc` refuses at boot. Kept because the contracts are
 * written and tested, and because the shape is the thing most likely to be transcribed wrong later,
 * under time pressure, when the sender finally deploys.
 *
 * All three `EvaluationRequested` parameters are indexed, which is why the instruction id is
 * `topics[1]` of the receipt log: a state-changing call's return value is not available to an
 * external sender, so the event is the only way to learn it.
 */
export const evaluationSenderAbi = parseAbi([
    'function requestValidate(bytes32 jobId) payable returns (bytes32)',
    'function requestScoreJob(bytes32 jobId) payable returns (bytes32)',
    'function requestSettleCompetition(bytes32 competitionId) payable returns (bytes32)',
    'function setExtensionId()',
    'function extensionId() view returns (uint256)',
    'function extensionIdOrZero() view returns (uint256)',
    'event EvaluationRequested(bytes32 indexed instructionId, bytes32 indexed opCommand, bytes32 indexed subjectId)',
]);

/**
 * The five-field TEE-result shape shared by every `*FromTee` entrypoint.
 *
 * The order is the relay tuple: `[resultData, actionId, submissionTag, status, signature]`. The
 * enclave's answer is forwarded verbatim and the CONTRACT does the crypto — the relayer inspects
 * the signature at no point, which is the FCC counterpart of the same claim the EIP-712 path makes.
 */
export const jobEscrowFccAbi = parseAbi([
    'function releasePaymentFromTee(bytes resultData, bytes32 actionId, string submissionTag, uint8 status, bytes signature)',
    'function scoreJobFromTee(bytes resultData, bytes32 actionId, string submissionTag, uint8 status, bytes signature)',
]);

export const sealedCompetitionFccAbi = parseAbi([
    'function settleFromTee(bytes resultData, bytes32 actionId, string submissionTag, uint8 status, bytes signature)',
]);

/**
 * `SealedCompetition.CANCEL_WINDOW`. After `resolveAt + this`, `cancel()` is permissionless.
 *
 * The relayer never calls it. It surfaces the deadline at `/status` when the enclave answers that a
 * competition can never settle, because cancellation refunds the stakes and is a decision for a
 * person — an automated cancel would let one unsettleable competition teach the relayer to close
 * contests on its own.
 */
export const CANCEL_WINDOW_SECS = 3 * 24 * 60 * 60;
