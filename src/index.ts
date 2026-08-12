/**
 * index.ts — the library surface, and the process.
 *
 * Both, in one file, guarded by the entrypoint check at the bottom: importing this module gives you
 * the pieces, running it starts the relayer. The Sui version kept `src/index.ts` as a barrel of
 * twelve re-exports for a published package that nothing in the ten repos ever imported, and ran
 * the service from a separate `src/server.ts`. The package identity is gone; the entrypoint is here.
 *
 * THERE IS NO BOOT SELF-CHECK ON AUTHORITY, and that absence is the point. The intake engine
 * refuses to start unless its key matches `JobEscrow.intake()`, because its key IS its authority.
 * This process has none to verify: `scoreJob` and `settle` authenticate the TEE signature in their
 * arguments and ignore the sender, so any funded key works and a wrong one costs nothing. What IS
 * checked at boot is the two things that silently produce nothing: an unfunded wallet, and a
 * settlement mode whose infrastructure does not exist.
 */

import { pathToFileURL } from 'node:url';
import { formatEther } from 'viem';

export { jobEscrowAbi, sealedCompetitionAbi, teeRegistryAbi, CANCEL_WINDOW_SECS } from './abis.js';
export {
    coston2,
    makeRelayerChain,
    classifyTxError,
    ZERO_ADDRESS,
    type RelayerChain,
    type RelayerChainConfig,
    type JobState,
    type CompetitionState,
    type TxOutcome,
    type TxErrorKind,
} from './chain.js';
export {
    loadRelayerConfig,
    explainProblems,
    envSearchPaths,
    type RelayerConfig,
    type ConfigResult,
    type SettlementMode,
} from './config.js';
export { loadDotEnv } from './dotenv.js';
export { installNetPolicy } from './net.js';
export {
    makeEngineClient,
    EngineRefusal,
    jobSettleArgs,
    competitionSettleArgs,
    type EngineClient,
    type EngineKind,
} from './engineClient.js';
export {
    makeCompetitionIndexClient,
    type CompetitionIndexClient,
    type IndexedCompetition,
} from './indexClient.js';
export { makeScheduler, type Scheduler, type Verdict } from './schedule.js';
export {
    makeRelayer,
    SCORELESS_CATEGORY,
    SCORELESS_EVALUATOR_ID,
    type RunningRelayer,
    type RelayerStatus,
    type RelayedRecord,
} from './relayer.js';
export { makeEip712Backend } from './eip712Backend.js';
export { makeFccBackend } from './fccBackend.js';
export { ProxyClient, NotReadyError } from './proxy.js';
export { makeKeyWatch, bindingOf, isPrivateUrl, type KeyWatchStatus } from './keyWatch.js';
export { registerAttested, splitJwt, assertUncompressed } from './register.js';
export { makeRelayerServer } from './server.js';
export type { SettlementBackend, AttemptResult, Outcome, PauseReason } from './backend.js';

import { makeRelayerChain } from './chain.js';
import { explainProblems, loadRelayerConfig } from './config.js';
import { makeEip712Backend } from './eip712Backend.js';
import { makeEngineClient } from './engineClient.js';
import { makeFccBackend } from './fccBackend.js';
import { makeCompetitionIndexClient } from './indexClient.js';
import { makeKeyWatch, isPrivateUrl } from './keyWatch.js';
import { installNetPolicy } from './net.js';
import { makeRelayer } from './relayer.js';
import { makeRelayerServer } from './server.js';

async function main(): Promise<void> {
    const loaded = loadRelayerConfig();
    if (!loaded.ok) {
        // Every problem at once. An operator should need one restart, not four.
        console.error(explainProblems(loaded.problems, Number(process.env['CHAIN_ID'] ?? 114)));
        process.exit(1);
    }
    const config = loaded.config;

    installNetPolicy({ ipv4Only: config.ipv4Only });

    const chain = makeRelayerChain({
        rpcUrl: config.rpcUrl,
        chainId: config.chainId,
        privateKey: config.privateKey,
        jobEscrow: config.jobEscrow,
        sealedCompetition: config.sealedCompetition,
        teeRegistry: config.teeRegistry,
        fromBlock: config.fromBlock,
        pollMs: config.pollMs,
        rpcTimeoutMs: config.rpcTimeoutMs,
        txTimeoutMs: config.txTimeoutMs,
        onError: (where, err) =>
            console.error(
                `[relayer] ${where}: ${err instanceof Error ? err.message : String(err)}`,
            ),
    });

    const engine = makeEngineClient({
        baseUrl: config.engineUrl,
        token: config.engineToken,
        timeoutMs: config.engineTimeoutMs,
        healthTimeoutMs: config.keyWatch.healthTimeoutMs,
    });

    const backend =
        config.mode === 'fcc'
            ? makeFccBackend({
                  chain,
                  jobEscrow: config.jobEscrow,
                  sealedCompetition: config.sealedCompetition,
                  instructionSender: config.instructionSender,
                  proxyUrl: config.proxyUrl,
                  instructionFeeWei: config.instructionFeeWei,
                  resultTimeoutSecs: config.resultTimeoutSecs,
                  pollIntervalSecs: config.settleRetrySecs,
                  proxyTimeoutMs: config.proxyTimeoutMs,
                  log: (line) => console.log(line),
              })
            : makeEip712Backend({
                  chain,
                  engine,
                  jobEscrow: config.jobEscrow,
                  sealedCompetition: config.sealedCompetition,
                  log: (line) => console.log(line),
              });

    // keyWatch binds whatever key the engine reports, so a public ENGINE_URL is an open offer to
    // bind a stranger's key as the chain's active TEE. Refusing at boot rather than at the moment
    // it matters, because by then it has already happened.
    if (config.keyWatch.enabled && !isPrivateUrl(config.engineUrl)) {
        if (!config.keyWatch.allowPublicTeeUrl) {
            console.error(
                [
                    `[relayer] keyWatch is enabled and ENGINE_URL (${config.engineUrl}) is not a private address.`,
                    "This supervisor binds whatever key that host reports as the chain's active TEE, so pointing",
                    'it at a public host means binding whoever answers. Use a loopback or private address, or set',
                    'KEYWATCH_ALLOW_PUBLIC_TEE_URL=true if you genuinely control that host.',
                ].join('\n'),
            );
            process.exit(1);
        }
        console.warn(
            `[relayer] WARNING keyWatch is pointed at a non-private ENGINE_URL (${config.engineUrl}) ` +
                'and KEYWATCH_ALLOW_PUBLIC_TEE_URL is set. Whoever answers that host can become the active TEE.',
        );
    }

    // The competition index is a DISCOVERY source, and its absence is a real limitation rather
    // than a preference — so it is stated at boot, in the units that make it actionable. Coston2
    // blocks are ~1.7s, so the default 5000 is under three hours and a tighter local setting can be
    // minutes. A competition resolving past that horizon is held only by an in-memory timer.
    const competitionIndex =
        config.competitionEngineUrl === undefined
            ? undefined
            : makeCompetitionIndexClient({
                  baseUrl: config.competitionEngineUrl,
                  timeoutMs: config.competitionEngineTimeoutMs,
              });
    if (competitionIndex === undefined) {
        const horizonMins = Math.round((Number(config.reconcileLookbackBlocks) * 1.7) / 60);
        console.warn(
            `[relayer] WARNING no COMPETITION_ENGINE_URL: competitions are discovered by a chain ` +
                `scan bounded to RECONCILE_LOOKBACK_BLOCKS=${config.reconcileLookbackBlocks} ` +
                `(roughly ${horizonMins} minutes of Coston2). A competition resolving further out ` +
                `than that is held only by an in-memory timer and is settled by NOTHING after a ` +
                `restart. Set COMPETITION_ENGINE_URL to remove the horizon.`,
        );
    } else {
        console.log(`[relayer] competition discovery: ${competitionIndex.baseUrl}/competitions`);
    }

    const relayer = makeRelayer({
        chain,
        backend,
        ...(competitionIndex === undefined ? {} : { competitionIndex }),
        settleDelaySecs: config.settleDelaySecs,
        settleRetrySecs: config.settleRetrySecs,
        settleMaxAttempts: config.settleMaxAttempts,
        reconcileLookbackBlocks: config.reconcileLookbackBlocks,
        reconcileIntervalSecs: config.reconcileIntervalSecs,
        log: (line) => console.log(line),
    });

    const keyWatch = makeKeyWatch({
        chain,
        engine,
        teeRegistry: config.teeRegistry,
        enabled: config.keyWatch.enabled,
        intervalSecs: config.keyWatch.intervalSecs,
        confirmPolls: config.keyWatch.confirmPolls,
        minRegisterIntervalSecs: config.keyWatch.minRegisterIntervalSecs,
        log: (line) => console.log(line),
    });

    // An unfunded relayer starts cleanly, watches correctly, and settles nothing — the failure is
    // invisible until a job is already due. Reported at boot, and again on /health.
    const balance = await chain.balance();
    if (balance === 0n) {
        console.warn(
            `[relayer] WARNING ${chain.account} holds no C2FLR. Nothing can be relayed until it is funded ` +
                '(https://faucet.flare.network/coston2).',
        );
        relayer.pause('wallet-dry');
    }

    console.log(
        `[relayer] ${config.mode} mode as ${chain.account} (${formatEther(balance)} C2FLR) on chain ${config.chainId}`,
    );
    console.log(
        `[relayer] JobEscrow ${config.jobEscrow} · SealedCompetition ${config.sealedCompetition} · from block ${config.fromBlock}`,
    );
    if (config.mode === 'eip712') console.log(`[relayer] engine ${config.engineUrl}`);

    await relayer.start();
    keyWatch.start();

    const server = makeRelayerServer({
        port: config.port,
        chainId: config.chainId,
        account: chain.account,
        status: () => relayer.status(),
        balance: () => chain.balance(),
        keyWatch: () => keyWatch.status(),
        log: (line) => console.log(line),
    });

    // Container orchestration sends SIGTERM. Without a handler the process is SIGKILLed with its
    // watchers still polling and, under FCC, an in-flight instruction id lost along with its fee.
    // The Sui service had `stop()` written and never called it from the server path at all.
    let closing = false;
    const shutdown = (signal: string): void => {
        if (closing) return;
        closing = true;
        console.log(`[relayer] ${signal} received, stopping`);
        keyWatch.stop();
        relayer.stop();
        server.close(() => process.exit(0));
        // A client holding the health socket open must not keep the process alive forever.
        setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
    main().catch((err: unknown) => {
        console.error(
            `[relayer] failed to start: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
    });
}
