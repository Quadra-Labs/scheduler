/**
 * proxy.ts — reading a Flare TEE machine's answer out of the extension proxy.
 *
 * Part of the dormant FCC path. Adapted from `evaluation-engine/src/fcc/proxy.ts`, which is the
 * quadra-side port of the same client; the relayer needs `result()` (which that copy does not
 * expose, because the enclave never polls for its own answers) and keeps `publicKey()` for the
 * preflight log.
 *
 * A 404 IS NOT AN ERROR HERE. It is the proxy's normal "not answered yet" while an instruction is
 * in flight, and treating it as a failure turns every in-progress settlement into a retry storm.
 */

import type { Hex } from 'viem';

/** The proxy's "ask again later". Not a fault. */
export class NotReadyError extends Error {
    constructor(path: string) {
        super(`${path}: not ready`);
        this.name = 'NotReadyError';
    }
}

export interface TeeInfo {
    readonly teeInfo?: { readonly publicKey?: { readonly x?: string; readonly y?: string } };
    readonly machineData?: { readonly codeHash?: string; readonly platform?: string };
}

export interface ActionResultPayload {
    readonly data: Hex;
    readonly id: Hex;
    readonly submissionTag: string;
    readonly status: number;
    /** Present when the enclave refused. Carries the `kind: message` prefix `errors.ts` encodes. */
    readonly log?: string;
}

export interface ActionResponse {
    readonly result: ActionResultPayload;
    readonly signature: Hex;
}

export class ProxyClient {
    constructor(
        private readonly baseUrl: string,
        private readonly timeoutMs: number,
    ) {}

    async info(): Promise<TeeInfo> {
        return this.get<TeeInfo>('/info');
    }

    /**
     * The TEE's public key, in the form anything sealing to it must use.
     *
     * The proxy reports X and Y separately. Concatenating them WITHOUT the `0x04` uncompressed-point
     * tag produces a key that looks plausible, passes every length check, and encrypts to something
     * the enclave cannot open — so the tag is added here, once, rather than at each call site.
     */
    async publicKey(): Promise<Hex> {
        const info = await this.info();
        const x = (info.teeInfo?.publicKey?.x ?? '').replace(/^0x/, '').padStart(64, '0');
        const y = (info.teeInfo?.publicKey?.y ?? '').replace(/^0x/, '').padStart(64, '0');
        return `0x04${x}${y}`;
    }

    /** The enclave's signed answer, or undefined while it is still working. */
    async result(instructionId: Hex): Promise<ActionResponse | undefined> {
        try {
            return await this.get<ActionResponse>(`/action/result/${instructionId}`);
        } catch (err) {
            if (err instanceof NotReadyError) return undefined;
            throw err;
        }
    }

    private async get<T>(path: string): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const res = await fetch(`${this.baseUrl}${path}`, { signal: controller.signal });
            if (res.status === 404) throw new NotReadyError(path);
            if (!res.ok) {
                throw new Error(`proxy ${path} returned ${res.status}: ${await res.text()}`);
            }
            return (await res.json()) as T;
        } catch (err) {
            if (err instanceof NotReadyError) throw err;
            if (err instanceof Error && err.name === 'AbortError') {
                throw new Error(`proxy request to ${path} timed out after ${this.timeoutMs}ms`);
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }
}
