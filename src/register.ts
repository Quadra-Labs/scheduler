/**
 * register.ts — binding the enclave's key on chain by relaying its attestation.
 *
 * An in-process port of `evaluation-engine/src/cli/selfRegister.ts`. The CLI stays the documented
 * manual path; this exists because a supervisor needs programmatic outcomes — rate-limit state,
 * ledger records, a reason string for `/status` — which a child process cannot return cleanly, and
 * because shelling into a sibling checkout would couple the relayer host to a pnpm layout.
 *
 * WHY THE RELAYER MAY DO THIS AT ALL. `TeeRegistry.register` is PERMISSIONLESS: the credential is
 * the Google-signed Confidential Space token, not `msg.sender`. Three properties follow, and they
 * are the reason this belongs out here rather than inside the enclave:
 *
 *   - The enclave never needs gas. It holds no C2FLR, so it cannot be starved into failing to
 *     register, and its key signs nothing but settlements.
 *   - This process cannot substitute a key. It relays bytes it cannot alter: change the wallet and
 *     the on-chain nonce check fails, change the token and the RSA signature fails. The worst a
 *     hostile relayer can do is decline, and then anyone else can do it instead.
 *   - The token is minted for ONE key. The nonce commits to exactly this (wallet, pubkey), so a
 *     token captured off the wire binds nothing else.
 *
 * The four guards below are ported deliberately and none of them is optional. Each one turns a
 * failure that would otherwise surface as an opaque revert deep inside the verifier into a sentence
 * naming what is actually wrong.
 */

import type { Abi, Address, Hex } from 'viem';
import { teeRegistryAbi } from './abis.js';
import type { RelayerChain } from './chain.js';
import type { EngineClient } from './engineClient.js';

/**
 * What a simulated attestation returns — `evaluation-engine/src/attestation.ts`.
 *
 * Deliberately not JWT-shaped on that side, so it can never parse as one.
 */
const SIMULATED_TOKEN = 'SIMULATED_ATTESTATION_TOKEN';

export interface RegisterResult {
    readonly ok: boolean;
    readonly reason: string;
    readonly txHash?: Hex | undefined;
    readonly wallet?: Address | undefined;
}

/**
 * Split a JWT into the three base64url segments the contract verifies.
 *
 * A copy of `evaluation-engine/src/attestation.ts::splitJwt`, which is fifteen lines of base64url
 * decoding with no protocol content of its own. The contract takes the DECODED bytes.
 */
export function splitJwt(jwt: string): { header: Hex; payload: Hex; signature: Hex } {
    const parts = jwt.split('.');
    if (parts.length !== 3) {
        throw new Error(`expected a three-part JWT, got ${parts.length} parts`);
    }
    const [header, payload, signature] = parts as [string, string, string];
    const decode = (segment: string): Hex =>
        `0x${Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex')}`;
    return { header: decode(header), payload: decode(payload), signature: decode(signature) };
}

/**
 * The 65-byte uncompressed form, starting `0x04`.
 *
 * A copy of `evaluation-engine/src/keys.ts::assertUncompressed`, and the same check
 * `agent/app/src/seal.ts` makes before it spends anything. A key missing the `0x04` tag looks
 * plausible and encrypts to nothing the enclave can open.
 */
export function assertUncompressed(publicKey: string): void {
    const bytes = publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey;
    if (bytes.length !== 130 || !bytes.startsWith('04')) {
        throw new Error(
            'TEE public key must be the 65-byte uncompressed form starting 0x04; ' +
                `got ${bytes.length / 2} bytes starting 0x${bytes.slice(0, 2)}`,
        );
    }
}

export interface RegisterDeps {
    readonly chain: RelayerChain;
    readonly engine: EngineClient;
    readonly teeRegistry: Address;
    readonly log?: (line: string) => void;
}

/**
 * Fetch the enclave's identity and attestation, and relay them to `TeeRegistry.register`.
 *
 * Returns rather than throws for every expected refusal, because the caller is a loop that must
 * back off rather than crash.
 */
export async function registerAttested(deps: RegisterDeps): Promise<RegisterResult> {
    const log = deps.log ?? ((): void => {});

    const identity = await deps.engine.pubkey();
    if (identity.address === undefined || identity.publicKey === undefined) {
        return { ok: false, reason: '/pubkey did not return an address and a public key' };
    }
    try {
        assertUncompressed(identity.publicKey);
    } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    const attestation = await deps.engine.attestation();
    if (!attestation.token) {
        return { ok: false, reason: '/attestation returned no token' };
    }

    // The single most important guard. A simulated token proves nothing; sending it reverts deep
    // inside the verifier with a parse error an operator would reasonably read as "the verifier is
    // broken" rather than "this VM is not a Confidential Space VM".
    if (attestation.simulated || attestation.token === SIMULATED_TOKEN) {
        return {
            ok: false,
            reason:
                'the engine returned a SIMULATED attestation token, which proves nothing and cannot be ' +
                'registered. Run the engine on a real Confidential Space VM with SIMULATE_ATTESTATION=false, ' +
                "or bind the dev path by hand with the engine's `register-tee` (owner-asserted, no attestation).",
        };
    }

    // The enclave mints a fresh key at every boot, and the nonce inside the token commits to the
    // key it held when the token was requested. A restart between the two GETs above leaves a token
    // that is valid and binds a key nobody holds.
    if (
        attestation.address &&
        attestation.address.toLowerCase() !== identity.address.toLowerCase()
    ) {
        return {
            ok: false,
            reason:
                `the token was minted for ${attestation.address} but /pubkey reports ${identity.address} — ` +
                'the engine restarted between the two calls, so the nonce commits to a key it no longer holds',
        };
    }

    const { header, payload, signature } = splitJwt(attestation.token);

    log(`[keywatch] relaying attested registration for ${identity.address}`);
    const out = await deps.chain.send(
        'register',
        deps.teeRegistry,
        teeRegistryAbi as Abi,
        'register',
        [header, payload, signature, identity.address, identity.publicKey],
    );
    if (!out.ok) {
        return {
            ok: false,
            reason: out.errorName ?? out.message,
            txHash: out.hash,
        };
    }

    // Read back rather than trusting the receipt. A mined transaction that did not move the binding
    // is the state this whole supervisor exists to detect, so it must not be reported as a success.
    const bound = await deps.chain.activeTeeWallet();
    if (bound.toLowerCase() !== identity.address.toLowerCase()) {
        return {
            ok: false,
            reason: `the transaction landed but activeTeeWallet reads ${bound}, not ${identity.address}`,
            txHash: out.hash,
        };
    }

    return { ok: true, reason: 'bound', txHash: out.hash, wallet: bound };
}
