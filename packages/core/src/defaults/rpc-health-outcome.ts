import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import type { RpcCellClass } from "../interfaces/rpc-health.js";
import { isAbortedRpcError, RpcRateLimitError, RpcTimeoutError } from "./json-rpc-errors.js";
import { isTransientRpcError, isValidRpcError, rejectionOf } from "./rpc-executor-errors.js";

/** How one finished request moves endpoint health; never affects what the response means. */
export type HealthOutcome =
	| { readonly kind: "good" }
	| { readonly kind: "neutral" }
	| { readonly kind: "transient" }
	| { readonly kind: "rate-limit"; readonly retryAfterMs?: number }
	| { readonly kind: "hard"; readonly censored: boolean }
	| { readonly kind: "slow" }
	| { readonly kind: "none" };

export interface OutcomeContext {
	/** The per-attempt read share elapsed, so an abort means the endpoint was too slow. */
	readonly shareExpired: boolean;
	/** The caller cancelled or its deadline passed; nothing is learned about the endpoint. */
	readonly cancelled: boolean;
}

/** Failure weights from docs/design/provider-health.md §2. */
export function healthOutcomeOf(error: unknown, context: OutcomeContext): HealthOutcome {
	if (error instanceof DeadlineExceededError || error instanceof OperationCancelledError)
		return { kind: "none" };
	if (error instanceof RpcRateLimitError) {
		// A 503 means the endpoint is down, not throttled.
		if (!error.clearsQuickly) return { kind: "hard", censored: false };
		return { kind: "rate-limit", retryAfterMs: error.retryAfterMs };
	}
	if (isValidRpcError(error)) return validOutcome(error);
	if (isAbortedRpcError(error) && !context.shareExpired) return { kind: "none" };
	if (context.cancelled && !context.shareExpired) return { kind: "none" };
	// A timed-out request feeds its elapsed time as a censored latency sample.
	return { kind: "hard", censored: error instanceof RpcTimeoutError || isAbortedRpcError(error) };
}

/** A timed-out heavy read (getBlockReceipts on a busy block) is slowness of that cell, not an endpoint fault. */
export function cellScopedOutcome(cell: RpcCellClass, outcome: HealthOutcome): HealthOutcome {
	if (cell === "heavy" && outcome.kind === "hard" && outcome.censored) return { kind: "slow" };
	return outcome;
}

/** Unknown block / header not found: the node lags the head, which is not a failure. */
export function isUnknownBlockError(error: unknown): boolean {
	if (!isValidRpcError(error)) return false;
	if (error.code === 19 || error.code === 26) return true;
	const message = error.rpcMessage.toLowerCase();
	return message.includes("header not found") || message.includes("unknown block");
}

function validOutcome(error: unknown): HealthOutcome {
	if (isUnknownBlockError(error)) return { kind: "neutral" };
	if (rejectionOf(error)) return { kind: "good" };
	if (isTransientRpcError(error)) return { kind: "transient" };
	return { kind: "good" };
}
