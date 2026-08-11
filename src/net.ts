/**
 * net.ts — outbound socket policy, installed once at process boot.
 *
 * Kept from the Sui service, where it lived as an import side effect at the top of `config.ts`.
 * That placement meant the dispatcher was installed only if something happened to import config
 * first, which is exactly the kind of ordering that works until it does not. It is an explicit call
 * from `index.ts` now.
 *
 * Why it still matters after the chain changed: `coston2-api.flare.network` and the DA layer are
 * dual-stack, and on a host with a broken IPv6 route the connect hangs rather than failing. A hung
 * connect is indistinguishable from a dead relayer — no error, no log, no settlement — and the
 * default connect timeout is long enough for a due job to miss its window entirely.
 *
 * Env-gated rather than unconditional: pinning family 4 would break an IPv6-only deployment, and
 * "anyone can run a relayer" has to include those.
 */

import { Agent, setGlobalDispatcher } from 'undici';

export interface NetOptions {
    /** Pin outbound sockets to IPv4. Default true; set false on an IPv6-only host. */
    readonly ipv4Only: boolean;
    readonly connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

export function installNetPolicy(options: NetOptions): void {
    if (!options.ipv4Only) return;
    setGlobalDispatcher(
        new Agent({
            connect: {
                timeout: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
                family: 4,
            },
        }),
    );
}
