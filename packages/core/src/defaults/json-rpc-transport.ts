import { safeRpcLabel } from "../rpc-label.js";
import {
	isRateLimitRpcError,
	isRpcEnvelope,
	parseRetryAfterMs,
	redactRpcMessage,
} from "./json-rpc-envelope.js";
import {
	RPC_ABORTED_MESSAGE,
	RpcHttpStatusError,
	RpcRateLimitError,
	RpcResponseError,
	RpcTimeoutError,
} from "./json-rpc-errors.js";

const METHOD_NOT_FOUND_CODE = -32601;

export class JsonRpcClient {
	readonly #rpcUrl: string;
	readonly #timeoutMs: number;
	readonly #unsupportedMethods = new Set<string>();
	#rpcIdCounter = 0;

	constructor(rpcUrl: string, timeoutMs = 15_000) {
		this.#rpcUrl = rpcUrl;
		this.#timeoutMs = timeoutMs;
	}

	async call(
		method: string,
		params: unknown[],
		signal?: AbortSignal,
		onInvoked?: () => void,
	): Promise<unknown> {
		if (signal?.aborted) throw new RpcResponseError(-1, RPC_ABORTED_MESSAGE);
		if (this.#unsupportedMethods.has(method)) {
			throw new RpcResponseError(
				METHOD_NOT_FOUND_CODE,
				`method ${method} is not available on ${safeRpcLabel(this.#rpcUrl)}`,
			);
		}

		const id = ++this.#rpcIdCounter;
		const body = JSON.stringify({
			jsonrpc: "2.0",
			method,
			params,
			id,
		});

		const controller = new AbortController();
		let timedOut = false;
		let rejectDeadline: (error: Error) => void = () => {};
		const deadline = new Promise<never>((_resolve, reject) => {
			rejectDeadline = reject;
		});
		const timeoutHandle = setTimeout(() => {
			timedOut = true;
			controller.abort();
			rejectDeadline(new RpcTimeoutError(safeRpcLabel(this.#rpcUrl), this.#timeoutMs));
		}, this.#timeoutMs);
		const onAbort = () => {
			controller.abort();
			rejectDeadline(new RpcResponseError(-1, RPC_ABORTED_MESSAGE));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (signal?.aborted) onAbort();
			const response = await Promise.race([
				invokeFetch(
					this.#rpcUrl,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body,
						signal: controller.signal,
					},
					onInvoked,
				),
				deadline,
			]);

			const httpOk = response.status >= 200 && response.status < 300;

			const json: unknown = await Promise.race([response.json(), deadline]).catch(
				(error: unknown) => {
					if (error instanceof SyntaxError) {
						throw httpOk
							? new RpcResponseError(-1, "Malformed JSON-RPC response body")
							: httpStatusError(response);
					}
					throw error;
				},
			);
			if (!isRpcEnvelope(json, id)) {
				if (!httpOk) throw httpStatusError(response);
				throw new RpcResponseError(-1, "Malformed JSON-RPC response envelope");
			}

			// Providers send real JSON-RPC errors (e.g. "Unknown block") with 4xx/5xx status.
			if (json.error) throw this.responseError(method, response, json.error);
			if (!httpOk) throw httpStatusError(response);

			return json.result;
		} catch (error) {
			if (timedOut) throw new RpcTimeoutError(safeRpcLabel(this.#rpcUrl), this.#timeoutMs);
			throw error;
		} finally {
			clearTimeout(timeoutHandle);
			signal?.removeEventListener("abort", onAbort);
		}
	}
	private responseError(
		method: string,
		response: Response,
		error: { code: number; message: string },
	): Error {
		const status = response.status;
		if (error.code === METHOD_NOT_FOUND_CODE && status >= 200 && status < 300) {
			this.#unsupportedMethods.add(method);
			return new RpcResponseError(
				METHOD_NOT_FOUND_CODE,
				`method ${method} is not available on ${safeRpcLabel(this.#rpcUrl)}`,
			);
		}
		if (status === 429) return new RpcRateLimitError(status, retryAfterOf(response));
		if (status >= 200 && status < 300 && isRateLimitRpcError(error.code, error.message))
			return new RpcRateLimitError(status, retryAfterOf(response));
		return new RpcResponseError(error.code, redactRpcMessage(error.message), status);
	}
}

function invokeFetch(url: string, init: RequestInit, onInvoked?: () => void): Promise<Response> {
	onInvoked?.();
	return fetch(url, init);
}

function retryAfterOf(response: Response): number | undefined {
	return parseRetryAfterMs(response.headers.get("retry-after"));
}

function httpStatusError(response: Response): Error {
	if (response.status === 429 || response.status === 503)
		return new RpcRateLimitError(response.status, retryAfterOf(response));
	return new RpcHttpStatusError(response.status);
}
