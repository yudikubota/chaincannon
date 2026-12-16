import type {
	BroadcastEvidence,
	RpcEndpointOptions,
	RpcHealthSnapshot,
	RpcReadInput,
	RpcReadMethod,
	RpcReadResult,
	RpcSendInput,
} from "../rpc-types.js";
import type { OperationControl } from "./cancellation.js";
import type { Clock } from "./clock.js";
import type { RpcHealthEvent, RpcHealthOptions } from "./rpc-health.js";

export interface RpcExecutorOptions {
	readonly clock: Clock;
	readonly endpoints: readonly RpcEndpointOptions[];
	readonly requestTimeoutMs: number;
	readonly cooldownMs: number;
	readonly maxCooldownMs: number;
	readonly readMaxAttempts: number;
	/** Health-model overrides; docs/design/provider-health.md. Defaults to DEFAULT_RPC_HEALTH. */
	readonly health?: Partial<RpcHealthOptions>;
	/** Transition-only health notifications (breaker moves, rate-limit streaks, pin moves). */
	readonly onHealthEvent?: (event: RpcHealthEvent) => void;
}

export interface RpcExecutor {
	read<M extends RpcReadMethod>(input: RpcReadInput<M>): Promise<RpcReadResult<M>>;
	/** One wire invocation. The engine owns retries; docs/design/reliability.md §3. */
	send(input: RpcSendInput): Promise<BroadcastEvidence>;
	health(): readonly RpcHealthSnapshot[];
	close(control: OperationControl): Promise<void>;
}
