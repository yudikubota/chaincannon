import type { RpcCellClass, RpcCellHealth, RpcHealthEvent } from "../interfaces/rpc-health.js";
import type { RpcEndpointOptions, RpcHealthSnapshot } from "../rpc-types.js";
import type { JsonRpcClient } from "./json-rpc-transport.js";
import type { HealthBook } from "./rpc-health-book.js";
import { PRIMARY_READ_CLASSES, RPC_CELL_CLASSES } from "./rpc-method-class.js";

export const SLOW_ENDPOINT_COOLDOWN_MS = 1_000;

/** Static endpoint identity plus capability facts; health lives in the HealthBook. */
export interface RpcEndpointState {
	readonly config: RpcEndpointOptions;
	readonly label: string;
	readonly client: JsonRpcClient;
	chainId?: number;
	quarantined: boolean;
	readonly unsupportedMethods: Set<string>;
}

export interface SnapshotContext {
	readonly book: HealthBook;
	readonly nowMs: number;
	readonly weightShare: number;
	readonly pinnedWallets: number;
}

/** Derives the legacy snapshot fields from the book so broadcast probes keep their contract. */
export function endpointHealth(
	endpoint: RpcEndpointState,
	context: SnapshotContext,
): RpcHealthSnapshot {
	const { book, nowMs } = context;
	const id = endpoint.config.endpointId;
	const breaker = book.breaker(id);
	const blockedUntil = Math.max(
		breaker.state === "open" ? breaker.openUntilMs : 0,
		breaker.parkedUntilMs,
		...PRIMARY_READ_CLASSES.map((cell) => book.limitedUntil(id, cell)),
	);
	const cooling = blockedUntil > nowMs;
	const cells: Partial<Record<RpcCellClass, RpcCellHealth>> = {};
	for (const cell of RPC_CELL_CLASSES) cells[cell] = book.cellHealth(id, cell);
	return {
		endpointId: id,
		endpointLabel: endpoint.label,
		state: endpoint.quarantined ? "quarantined" : cooling ? "cooldown" : "eligible",
		retryAtMs: cooling ? blockedUntil : undefined,
		failures: book.consecutiveFailures(id),
		unsupportedMethods: [...endpoint.unsupportedMethods],
		breaker: breaker.state,
		weightShare: context.weightShare,
		rampFactor: book.rampFactor(id),
		cells,
		openCount: breaker.openCount,
		lastTransitionAtMs: Number.isFinite(breaker.lastTransitionAtMs)
			? breaker.lastTransitionAtMs
			: undefined,
		pinnedWallets: context.pinnedWallets,
	};
}

/** Health events fire from inside report paths; a throwing listener must never lose broadcast evidence. */
export function containedListener(
	listener: ((event: RpcHealthEvent) => void) | undefined,
): (event: RpcHealthEvent) => void {
	return (event) => {
		if (!listener) return;
		try {
			listener(event);
		} catch {
			// Diagnostics only; the listener's failure is not the endpoint's.
		}
	};
}
