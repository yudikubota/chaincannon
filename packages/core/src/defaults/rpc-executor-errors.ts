import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import { RpcRequestError } from "../error-rpc.js";
import type { EndpointIdentity, SanitizedCause } from "../lifecycle-types.js";
import type {
	AttemptInvocation,
	BroadcastEvidence,
	RejectionCode,
	RpcRejection,
} from "../rpc-types.js";
import {
	RpcHttpStatusError,
	RpcRateLimitError,
	RpcResponseError,
	RpcTimeoutError,
} from "./json-rpc-errors.js";

export function matchesSubmittedHash(returned: unknown, expected: string): boolean {
	return (
		typeof returned === "string" &&
		/^0x[0-9a-f]{64}$/i.test(returned) &&
		returned.toLowerCase() === expected.toLowerCase()
	);
}

export function isValidRpcError(error: unknown): error is RpcResponseError {
	return (
		error instanceof RpcResponseError &&
		(error.code !== -1 || error.httpStatus !== undefined) &&
		!(error instanceof RpcHttpStatusError)
	);
}

export function isTransientRpcError(error: unknown): boolean {
	if (!isValidRpcError(error)) return false;
	if (error.httpStatus !== undefined && (error.httpStatus >= 500 || error.httpStatus === 429))
		return true;
	if (error.code === -32005) return true;
	if (error.code === -32603) return true;
	if (error.code === 19 || error.code === 26) return true;
	const message = error.rpcMessage.toLowerCase();
	if (
		message.includes("header not found") ||
		message.includes("unknown block") ||
		message.includes("no available upstream") ||
		message.includes("backend error")
	)
		return true;
	return (
		error.code === -32000 &&
		["timeout", "timed out", "busy", "try again"].some((phrase) => message.includes(phrase))
	);
}

export interface SendErrorResult {
	readonly evidence: BroadcastEvidence;
	readonly health: "success" | "failure" | "none";
	readonly unsupported: boolean;
}

export function sendErrorEvidence(
	invocation: AttemptInvocation,
	error: unknown,
	context: { readonly replacement: boolean; readonly cancelled: boolean },
): SendErrorResult {
	const rejection =
		error instanceof RpcResponseError &&
		error.httpStatus !== undefined &&
		(error.httpStatus < 200 || error.httpStatus >= 300)
			? undefined
			: rejectionOf(error, { replacement: context.replacement });
	if (rejection === "already-known") {
		return {
			evidence: { ...invocation, kind: "accepted", via: "already-known" },
			health: "success",
			unsupported: false,
		};
	}
	if (rejection) {
		return {
			evidence: { ...invocation, kind: "rejected", rejection },
			health: "success",
			unsupported: rejection.code === "unsupported-method",
		};
	}
	const health = isValidRpcError(error)
		? "success"
		: context.cancelled ||
				error instanceof DeadlineExceededError ||
				error instanceof OperationCancelledError
			? "none"
			: "failure";
	return {
		evidence: { ...invocation, kind: "unknown", cause: sanitizedCause(error) },
		health,
		unsupported: false,
	};
}

export function rpcReadFailure(
	endpoint: EndpointIdentity,
	method: string,
	error: unknown,
): RpcRequestError {
	const rpcCode = isValidRpcError(error) ? error.code : undefined;
	const kind =
		error instanceof RpcTimeoutError
			? "timeout"
			: error instanceof TypeError ||
					error instanceof SyntaxError ||
					(error instanceof RpcResponseError && error.code === -1 && !isValidRpcError(error))
				? "malformed"
				: rpcCode !== undefined
					? "rejected"
					: "transport";
	return new RpcRequestError({
		kind,
		method,
		...endpoint,
		possibleExposure: false,
		rpcCode,
		cause: sanitizedCause(error),
	});
}

export function unavailableRpc(method: string): RpcRequestError {
	return new RpcRequestError({
		kind: "transport",
		method,
		endpointId: "",
		endpointLabel: "rpc",
		possibleExposure: false,
		cause: { name: "RpcUnavailable", message: "No eligible RPC endpoint" },
	});
}

export function unsupportedRpc(endpoint: EndpointIdentity, method: string): RpcRequestError {
	return new RpcRequestError({
		kind: "rejected",
		method,
		...endpoint,
		possibleExposure: false,
		rpcCode: -32601,
		cause: { name: "RpcResponseError", message: "RPC method is unsupported", code: "-32601" },
	});
}

export function sanitizedCause(error: unknown): SanitizedCause {
	if (error instanceof RpcResponseError) {
		return { name: error.name, message: "RPC returned an error", code: String(error.code) };
	}
	if (error instanceof RpcTimeoutError)
		return { name: error.name, message: "RPC request timed out" };
	if (error instanceof RpcRateLimitError) return { name: error.name, message: "RPC rate limited" };
	if (error instanceof RpcRequestError) {
		return { name: error.name, message: `RPC ${error.details.kind} failure` };
	}
	return {
		name: error instanceof Error ? error.name : "UnknownError",
		message: "RPC request failed",
	};
}

export function rejectionOf(
	error: unknown,
	context?: { readonly replacement: boolean },
): RpcRejection | "already-known" | undefined {
	if (!isValidRpcError(error)) return undefined;
	const message = error.rpcMessage.toLowerCase();
	if (
		["already known", "already_exists:", "known transaction", "already imported"].some((text) =>
			message.trimStart().startsWith(text),
		)
	)
		return "already-known";
	const code = rejectionCode(message, error.code, context?.replacement ?? false);
	if (!code) return undefined;
	return { code, rpcCode: error.code, cause: sanitizedCause(error) };
}

function rejectionCode(
	message: string,
	rpcCode: number,
	replacement: boolean,
): RejectionCode | undefined {
	if (rpcCode === -32601) return "unsupported-method";
	if (
		message.includes("nonce too low") ||
		message.includes("nonce is too low") ||
		message.includes("nonce_too_low") ||
		message.includes("oldnonce")
	)
		return "nonce-too-low";
	if (message.includes("nonce too high")) return "nonce-too-high";
	if (
		message.includes("replacement transaction underpriced") ||
		message.includes("replacement underpriced")
	)
		return "replacement-underpriced";
	if (message.includes("fee_too_low") || (replacement && message.includes("fee too low")))
		return "replacement-underpriced";
	if (message.includes("intrinsic gas") || message.includes("out of gas")) return "intrinsic-gas";
	if (message.includes("insufficient funds") || message.includes("insufficient balance"))
		return "insufficient-funds";
	if (
		message.includes("transaction underpriced") ||
		message.includes("max fee per gas less than") ||
		message.includes("fee too low") ||
		message.includes("fee_too_low")
	)
		return "gas-underpriced";
	if ((rpcCode === 3 || rpcCode === -32603) && message.includes("revert"))
		return "invalid-transaction";
	if (message.includes("invalid transaction") || message.includes("invalid sender"))
		return "invalid-transaction";
	return undefined;
}
