import { RpcRequestError } from "../error-rpc.js";
import { isAbortedRpcError } from "./json-rpc-errors.js";
import {
	isTransientRpcError,
	isValidRpcError,
	rejectionOf,
	rpcReadFailure,
} from "./rpc-executor-errors.js";
import { type RpcEndpointState, SLOW_ENDPOINT_COOLDOWN_MS } from "./rpc-executor-health.js";
import type { HealthBook, HealthToken } from "./rpc-health-book.js";
import { cellScopedOutcome, healthOutcomeOf } from "./rpc-health-outcome.js";

const transientReadFailures = new WeakSet<RpcRequestError>();

/** True for a read failure this executor would itself retry on another attempt or endpoint. */
export function isTransientReadFailure(error: unknown): boolean {
	return error instanceof RpcRequestError && transientReadFailures.has(error);
}

function transient(failure: RpcRequestError): RpcRequestError {
	transientReadFailures.add(failure);
	return failure;
}

export interface ReadFailureContext {
	readonly book: HealthBook;
	readonly token: HealthToken;
	/** True when the per-attempt share (not the caller's deadline) has elapsed. */
	readonly shareExpired: boolean;
	/** True when the caller's own signal or deadline ended the request. */
	readonly cancelled: boolean;
}

/** Reports the failed read to the health book; returns the retryable failure or throws a terminal one. */
export function handleReadFailure(
	endpoint: RpcEndpointState,
	method: string,
	error: unknown,
	context: ReadFailureContext,
): RpcRequestError {
	const { book, token } = context;
	const outcome = cellScopedOutcome(token.cell, healthOutcomeOf(error, context));
	book.report(token, outcome);
	const identity = { endpointId: endpoint.config.endpointId, endpointLabel: endpoint.label };
	const failure = rpcReadFailure(identity, method, error);
	const rejection = rejectionOf(error);
	if (rejection && rejection !== "already-known" && rejection.code === "unsupported-method") {
		endpoint.unsupportedMethods.add(method);
		return failure;
	}
	if (isValidRpcError(error)) {
		// Providers that wrap reverts or funding errors in -32603 must not look transient.
		if (!rejection && isTransientRpcError(error)) return transient(failure);
		throw failure;
	}
	if (outcome.kind === "hard" && context.shareExpired && isAbortedRpcError(error))
		book.park(endpoint.config.endpointId, SLOW_ENDPOINT_COOLDOWN_MS);
	return transient(failure);
}

export interface ReadShareBudget {
	readonly attemptsLeft: number;
	/** True when the endpoint could take this read now. */
	readonly eligible: (endpoint: RpcEndpointState) => boolean;
}

/** Divides the deadline only among endpoints a read could still fail over to; a sole endpoint keeps it all. */
export function readSharePartCount(
	endpoints: readonly RpcEndpointState[],
	method: string,
	failed: ReadonlySet<string>,
	budget: ReadShareBudget,
): number {
	const eligible = endpoints.filter(
		(item) =>
			!item.quarantined &&
			!item.unsupportedMethods.has(method) &&
			!failed.has(item.config.endpointId) &&
			budget.eligible(item),
	).length;
	return Math.min(budget.attemptsLeft, Math.max(1, eligible));
}
