/**
 * keyWatch.ts — the enclave key re-registration supervisor.
 *
 * BUGS.md 36, second half. The enclave mints a FRESH key at every boot, which is correct for a TEE
 * — a persisted key is a key that outlived the attestation that vouched for it — and the cost is
 * that after any restart the key published on chain is stale. Everything an agent seals in the
 * meantime is addressed to a key nobody holds: those jobs settle at ZERO on an empty submission,
 * and the agent's Passport carries it. Nothing recovers them.
 *
 * The detection half already shipped inside the engine (`bindingOf`, reported at `/health`). This
 * is the automation half, and it lives here for one reason: `register` needs a transaction, so
 * whoever performs it must hold a funded key. The relayer already does, and the enclave
 * deliberately does not — gaslessness is a property worth more than the automation, since a TEE
 * that cannot be starved of gas cannot be starved into failing to register.
 *
 * FOUR STATES, AND THEY ARE THE ENGINE'S OWN VOCABULARY. Reusing `bindingOf`'s names rather than
 * inventing a second set is deliberate: two components disagreeing about what "registered" means is
 * the same class of bug as two `isTransient` definitions.
 *
 *   bound           chain names this instance's wallet AND key. Nothing to do.
 *   stale-key       the wallet matches and the PUBLIC KEY does not. The dangerous one: every
 *                   dashboard reads healthy, settlements verify, and every sealed payload is
 *                   addressed to something nobody can open. Act.
 *   unregistered    nothing is bound, or `revokeTee()` was called. Act — unless the pause was
 *                   deliberate, which is what the confirmation delay below is for.
 *   other-instance  a DIFFERENT enclave is bound. NEVER act: two supervisors fighting over
 *                   `activeTeeWallet` would flap the binding and strand payloads sealed in each
 *                   gap. This needs a person.
 *
 * THREE GUARDS, none of them optional:
 *
 *   - `ENGINE_URL` IS A TRUST BOUNDARY. This supervisor binds whatever key that host reports.
 *     Pointed at a hostile host, it binds the attacker's key as the chain's active TEE. Non-private
 *     URLs are refused unless an operator explicitly overrides.
 *   - RATE LIMITING. A crash-looping enclave mints a key per boot; an unthrottled supervisor would
 *     spend gas binding keys that are already gone. Both a confirmation count and a floor between
 *     attempts.
 *   - A SUCCESSFUL RE-REGISTRATION IS NOT A REPAIR. It fixes the future, not the gap. The log line
 *     says so, because an operator reading "re-registered OK" as "nothing was lost" will not go
 *     looking for the jobs that were.
 */

import type { Address, Hex } from 'viem';
import type { RelayerChain } from './chain.js';
import type { EngineClient, TeeBinding } from './engineClient.js';
import { registerAttested } from './register.js';

/** The engine's four states, plus what we report when we cannot reach it to ask. */
export type Binding = TeeBinding | 'unknown';

export interface KeyWatchStatus {
    readonly enabled: boolean;
    readonly binding: Binding;
    /** What the chain publishes right now. */
    readonly chainWallet: Address | undefined;
    /** What the enclave says it holds. Undefined when it is unreachable. */
    readonly engineWallet: Address | undefined;
    readonly lastCheckAt: number | undefined;
    readonly consecutiveBad: number;
    readonly lastRegisterAt: number | undefined;
    readonly lastResult: string | undefined;
    readonly gaveUp: boolean;
}

export interface KeyWatchDeps {
    readonly chain: RelayerChain;
    readonly engine: EngineClient;
    readonly teeRegistry: Address;
    readonly enabled: boolean;
    readonly intervalSecs: number;
    /** Consecutive bad polls before acting. Covers both a crash loop and a deliberate pause. */
    readonly confirmPolls: number;
    readonly minRegisterIntervalSecs: number;
    readonly log?: (line: string) => void;
}

export interface RunningKeyWatch {
    readonly start: () => void;
    readonly stop: () => void;
    readonly status: () => KeyWatchStatus;
    /** Exposed for the local tests: run exactly one poll and return what it decided. */
    readonly pollOnce: () => Promise<Binding>;
}

/** After this many failed registrations in a row, stop and wait for a person. */
const GIVE_UP_AFTER = 5;
const nowSecs = (): number => Math.floor(Date.now() / 1000);

/**
 * Whether a URL points somewhere only we can reach.
 *
 * Loopback, RFC1918, link-local and `.local` names. Anything else is a public host, and a public
 * host on the other end of this supervisor is an open offer to bind a stranger's key.
 */
export function isPrivateUrl(raw: string): boolean {
    let host: string;
    try {
        host = new URL(raw).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
    if (host === '::1' || host === '[::1]') return true;
    // Unique-local IPv6 (fc00::/7).
    if (/^\[?f[cd][0-9a-f]{2}:/.test(host)) return true;

    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4 === null) return false;
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
}

/**
 * Compare what the chain publishes against what the enclave holds.
 *
 * The public KEY is compared, not only the wallet. Checking the wallet alone is exactly how
 * `stale-key` stays invisible: `setActiveTee` takes the wallet and the key as separate arguments,
 * so they can disagree — after a partial re-bind, or on a fresh deployment where `Deploy.s.sol`
 * defaults `teePublicKey` to a one-byte `hex"04"` (BUGS.md 15). Case is normalised, because a hex
 * case difference is not a different key and a false `stale-key` sends an operator re-registering a
 * healthy enclave.
 */
export function bindingOf(
    chainWallet: Address,
    chainKey: Hex,
    engineWallet: Address | undefined,
    engineKey: Hex | undefined,
): Binding {
    if (engineWallet === undefined || engineKey === undefined) return 'unknown';
    if (chainWallet === '0x0000000000000000000000000000000000000000') return 'unregistered';
    if (chainWallet.toLowerCase() !== engineWallet.toLowerCase()) return 'other-instance';
    if (chainKey.toLowerCase() !== engineKey.toLowerCase()) return 'stale-key';
    return 'bound';
}

export function makeKeyWatch(deps: KeyWatchDeps): RunningKeyWatch {
    const log = deps.log ?? ((line: string) => console.log(line));

    let timer: ReturnType<typeof setInterval> | undefined;
    let binding: Binding = 'unknown';
    let chainWallet: Address | undefined;
    let engineWallet: Address | undefined;
    let lastCheckAt: number | undefined;
    let consecutiveBad = 0;
    let lastRegisterAt: number | undefined;
    let lastResult: string | undefined;
    let failures = 0;
    let gaveUp = false;
    let warnedOther = false;

    async function pollOnce(): Promise<Binding> {
        lastCheckAt = nowSecs();
        let chainKey: Hex = '0x';
        try {
            chainWallet = await deps.chain.activeTeeWallet();
            chainKey = await deps.chain.activeTeePublicKey();
        } catch (err) {
            // Without the chain's side there is nothing to compare, so nothing may be decided.
            binding = 'unknown';
            lastResult = `chain unreadable: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
            return binding;
        }

        let engineKey: Hex | undefined;
        try {
            const identity = await deps.engine.pubkey();
            engineWallet = identity.address;
            engineKey = identity.publicKey;
        } catch {
            // The engine is down or restarting. Report what the chain says and act on nothing:
            // acting needs its /pubkey and /attestation, and a down engine has neither.
            engineWallet = undefined;
            binding =
                chainWallet === '0x0000000000000000000000000000000000000000'
                    ? 'unregistered'
                    : 'unknown';
            lastResult = 'engine unreachable';
            consecutiveBad = 0;
            return binding;
        }

        binding = bindingOf(chainWallet, chainKey, engineWallet, engineKey);

        if (binding === 'bound') {
            if (consecutiveBad > 0) log('[keywatch] binding is healthy again');
            consecutiveBad = 0;
            failures = 0;
            gaveUp = false;
            warnedOther = false;
            lastResult = 'bound';
            return binding;
        }

        if (binding === 'other-instance') {
            // Deliberately terminal. Re-registering here would start a fight between two
            // supervisors over `activeTeeWallet`, and every payload sealed in each gap becomes
            // unopenable. One loud line, then nothing.
            consecutiveBad = 0;
            lastResult = 'another enclave is bound';
            if (!warnedOther) {
                warnedOther = true;
                log(
                    `[keywatch] a DIFFERENT enclave is bound (chain ${chainWallet}, engine ${engineWallet}). ` +
                        'Not re-registering: two supervisors flapping the binding would strand every payload ' +
                        'sealed in between. This needs a person.',
                );
            }
            return binding;
        }

        // stale-key or unregistered.
        consecutiveBad += 1;
        lastResult = `${binding} (${consecutiveBad}/${deps.confirmPolls})`;

        if (!deps.enabled) return binding;
        if (gaveUp) return binding;
        if (consecutiveBad < deps.confirmPolls) {
            // Not yet. This delay is what keeps a crash-looping enclave from being chased, and what
            // gives an operator who deliberately called revokeTee a visible window before anything
            // undoes it.
            log(
                `[keywatch] binding is "${binding}" (${consecutiveBad}/${deps.confirmPolls} polls); waiting for it to persist`,
            );
            return binding;
        }
        if (
            lastRegisterAt !== undefined &&
            nowSecs() - lastRegisterAt < deps.minRegisterIntervalSecs
        ) {
            return binding;
        }

        lastRegisterAt = nowSecs();
        try {
            const result = await registerAttested({
                chain: deps.chain,
                engine: deps.engine,
                teeRegistry: deps.teeRegistry,
                log,
            });
            lastResult = result.reason;
            if (result.ok) {
                failures = 0;
                consecutiveBad = 0;
                log(
                    `[keywatch] re-registered ${result.wallet} (tx ${result.txHash}). ` +
                        'This fixes the FUTURE only: anything sealed to the previous key while the ' +
                        'binding was stale stays permanently unopenable and will settle at zero.',
                );
            } else {
                failures += 1;
                log(`[keywatch] registration refused: ${result.reason}`);
            }
        } catch (err) {
            failures += 1;
            lastResult = err instanceof Error ? err.message.split('\n')[0] : String(err);
            log(`[keywatch] registration failed: ${lastResult}`);
        }

        if (failures >= GIVE_UP_AFTER) {
            gaveUp = true;
            log(
                `[keywatch] giving up after ${failures} failed registrations. ` +
                    'Nothing will seal to a key the enclave holds until an operator intervenes.',
            );
        }
        return binding;
    }

    return {
        start() {
            if (!deps.enabled) {
                log(
                    '[keywatch] disabled (KEYWATCH_ENABLED=false). An enclave restart will need a manual re-registration.',
                );
                return;
            }
            void pollOnce();
            timer = setInterval(() => void pollOnce(), deps.intervalSecs * 1000);
            timer.unref();
        },
        stop() {
            if (timer !== undefined) clearInterval(timer);
            timer = undefined;
        },
        status: () => ({
            enabled: deps.enabled,
            binding,
            chainWallet,
            engineWallet,
            lastCheckAt,
            consecutiveBad,
            lastRegisterAt,
            lastResult,
            gaveUp,
        }),
        pollOnce,
    };
}
