import type { BroadcastInput, BroadcastResult } from "../rpc-types.js";
import type { Clock } from "./clock.js";
import type { RpcExecutor } from "./rpc-executor.js";

export interface BroadcastRetryOptions {
	readonly maxInvocations: number;
	readonly timeoutMs: number;
	readonly initialBackoffMs: number;
	readonly maxBackoffMs: number;
}

export interface BroadcastEngineOptions {
	readonly clock: Clock;
	readonly rpc: RpcExecutor;
	readonly retry: BroadcastRetryOptions;
}

export interface BroadcastEngine {
	/** Invocations are sequential: await beforeInvoke, send, then onEvidence before the next invocation. Preserve family uncertainty; docs/design/reliability.md §3. */
	broadcast(input: BroadcastInput): Promise<BroadcastResult>;
}
