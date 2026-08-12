/**
 * server.ts — three routes, so a wedged relayer is visible.
 *
 * The Flare reference exposes nothing at all: its relayer logs to stdout and keeps no history, so
 * the one process that sees the whole due -> ask -> relay cycle is also the one that forgets it.
 * The Sui service had `/health`, `/status` and `/fired`, its e2e harness gated on `/health`, and
 * that shape is kept here almost unchanged — only the payloads moved.
 *
 * NO AUTHENTICATION, DELIBERATELY. The Sui version guarded this port because `/validate` lived
 * behind it and needed a Seal key to answer. That endpoint is gone: it required decryption, and the
 * relayer holds no key. What is left publishes what the chain already publishes plus counters about
 * this process, so there is no secret to protect and a token would only be one more thing to
 * misconfigure. The one field worth noting is `account` — a public address, and the wallet whose
 * balance an operator needs to watch.
 *
 * Two fields carry the weight. `paused` names the state in which nothing will settle no matter how
 * long you wait — a revoked TEE, a dry wallet, a rejected engine token — and it is the difference
 * between "quiet" and "broken". `balanceWei` is the only failure this process can have that nobody
 * else can fix for it.
 *
 * Node's own http, no framework: the Sui version pulled in Express for four routes.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Address } from 'viem';
import type { RelayerStatus } from './relayer.js';
import type { KeyWatchStatus } from './keyWatch.js';

export interface ServerDeps {
    readonly port: number;
    readonly chainId: number;
    readonly account: Address;
    readonly status: () => RelayerStatus;
    readonly balance: () => Promise<bigint>;
    readonly keyWatch: () => KeyWatchStatus | undefined;
    readonly log?: (line: string) => void;
}

/** bigint has no JSON representation, so every one of them leaves as a decimal string. */
function json(body: unknown): string {
    return JSON.stringify(body, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
    );
}

export function makeRelayerServer(deps: ServerDeps): Server {
    const send = (res: ServerResponse, code: number, body: unknown): void => {
        const text = json(body);
        res.writeHead(code, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(text),
        });
        res.end(text);
    };

    const server = createServer((req, res) => {
        const path = (req.url ?? '/').split('?')[0] ?? '/';
        if (req.method !== 'GET') {
            send(res, 405, { error: 'method not allowed' });
            return;
        }

        if (path === '/health') {
            // Balance is read live rather than cached: an operator hitting /health is usually
            // asking exactly this question, and a stale answer to it is worse than a slow one.
            void deps
                .balance()
                .then((balanceWei) => {
                    const s = deps.status();
                    send(res, 200, {
                        ok: s.paused === undefined,
                        mode: s.mode,
                        chainId: deps.chainId,
                        account: deps.account,
                        // Non-null means nothing will settle until it clears. Alert on this.
                        paused: s.paused ?? null,
                        balanceWei,
                        armed: s.armed.length,
                        relayed: s.counters.relayed,
                        gaveUp: s.counters.gaveUp,
                        needsCancel: s.needsCancel.length,
                        keyWatch: deps.keyWatch() ?? null,
                    });
                })
                .catch((err: unknown) => {
                    // The RPC is unreachable, which is itself the answer.
                    send(res, 503, {
                        ok: false,
                        error: err instanceof Error ? err.message.split('\n')[0] : String(err),
                    });
                });
            return;
        }

        if (path === '/status') {
            const s = deps.status();
            send(res, 200, {
                mode: s.mode,
                paused: s.paused ?? null,
                armed: s.armed,
                counters: s.counters,
                lastReconcileAt: s.lastReconcileAt ?? null,
                // How competitions are being found RIGHT NOW. `chain-scan` means the discovery
                // horizon is in force — by configuration or because the index is down — and an
                // armed entry with `via: 'event'` is then held by memory alone. Reported rather
                // than left to be inferred, because "armed but never reconciled" is invisible
                // otherwise and is exactly what a restart silently loses (BUGS.md 43).
                discovery: s.discovery,
                lastIndexSyncAt: s.lastIndexSyncAt ?? null,
                // Surfaced, never acted on: `cancel()` refunds the stakes and that is a person's
                // call. Each entry carries the timestamp it becomes permissionless.
                needsCancel: s.needsCancel,
                keyWatch: deps.keyWatch() ?? null,
            });
            return;
        }

        // `/fired` kept as the name the Sui harness and any existing dashboard already poll;
        // `/relayed` is the name that describes what the records now are.
        if (path === '/fired' || path === '/relayed') {
            send(res, 200, deps.status().relayed);
            return;
        }

        send(res, 404, { error: 'not found' });
    });

    server.listen(deps.port, () =>
        deps.log?.(`[relayer] http on :${deps.port} (/health /status /fired)`),
    );
    return server;
}
