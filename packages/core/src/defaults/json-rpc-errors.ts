/** Internal transport failures are translated to RpcRequestError or broadcast evidence. */
export class RpcTimeoutError extends Error {
	constructor(
		readonly rpcLabel: string,
		readonly timeoutMs: number,
	) {
		super(`RPC ${rpcLabel} did not respond within ${timeoutMs}ms`);
		this.name = "RpcTimeoutError";
	}
}
export const RPC_ABORTED_MESSAGE = "RPC request aborted";

export class RpcRateLimitError extends Error {
	constructor(
		readonly statusCode: number,
		readonly retryAfterMs?: number,
	) {
		super(`RPC rate limit hit with status ${statusCode}`);
		this.name = "RpcRateLimitError";
	}

	/** A 503 means the endpoint is down, not throttled; only throttling clears within seconds. */
	get clearsQuickly(): boolean {
		return this.statusCode !== 503;
	}
}
export class RpcResponseError extends Error {
	constructor(
		readonly code: number,
		readonly rpcMessage: string,
		readonly httpStatus?: number,
	) {
		super(`JSON-RPC error ${code}: ${rpcMessage}`);
		this.name = "RpcResponseError";
	}
}

export class RpcHttpStatusError extends RpcResponseError {
	constructor(status: number) {
		super(status, `HTTP status ${status}`, status);
		this.name = "RpcHttpStatusError";
	}
}

export function isAbortedRpcError(error: unknown): boolean {
	return (
		error instanceof RpcResponseError &&
		error.code === -1 &&
		error.httpStatus === undefined &&
		error.rpcMessage === RPC_ABORTED_MESSAGE
	);
}
