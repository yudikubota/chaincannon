import type { RpcEndpointOptions } from "@chaincannon/bench";
import {
	type Address,
	createPublicClient,
	createWalletClient,
	fallback,
	type Hash,
	type Hex,
	http,
	type PublicClient,
} from "viem";
import type { Account } from "viem/accounts";
import { MalformedRpcResponseError, RpcReadError, RpcRejectedError } from "./errors.js";

const REQUEST_TIMEOUT_MS = 20_000;
const ROUNDS = 2;
/** viem retries 429/5xx with exponential backoff from this base delay. */
const HTTP_RETRY = { retryCount: 4, retryDelay: 400 } as const;

export interface SendRequest {
	readonly to?: Address;
	readonly data?: Hex;
	readonly value?: bigint;
	readonly gas?: bigint;
	readonly gasPrice?: bigint;
	readonly maxFeePerGas?: bigint;
	readonly maxPriorityFeePerGas?: bigint;
}

interface PoolEndpoint {
	readonly endpointId: string;
	readonly url: string;
	readonly client: PublicClient;
}

/** Direct reads with failover across the real (never proxied) endpoints; errors carry names only. */
export class ReadPool {
	private readonly endpoints: readonly PoolEndpoint[];
	private cursor = 0;

	constructor(endpoints: readonly RpcEndpointOptions[]) {
		this.endpoints = endpoints.map((endpoint) => ({
			endpointId: endpoint.endpointId,
			url: endpoint.url,
			client: createPublicClient({
				transport: http(endpoint.url, { timeout: REQUEST_TIMEOUT_MS, ...HTTP_RETRY }),
			}),
		}));
	}

	get endpointIds(): string[] {
		return this.endpoints.map((endpoint) => endpoint.endpointId);
	}

	/** Read from one specific endpoint, no failover (used by the per-endpoint chainId check). */
	onEndpoint<T>(index: number, read: (client: PublicClient) => Promise<T>): Promise<T> {
		const endpoint = this.endpoints[index];
		if (!endpoint) throw new RpcReadError("onEndpoint", [], ["MissingEndpoint"]);
		return read(endpoint.client);
	}

	async read<T>(method: string, read: (client: PublicClient) => Promise<T>): Promise<T> {
		const causes: string[] = [];
		for (let round = 0; round < ROUNDS; round++) {
			for (let step = 0; step < this.endpoints.length; step++) {
				const endpoint = this.pick(step);
				try {
					return await read(endpoint.client);
				} catch (error) {
					causes.push(error instanceof Error ? error.name : "UnknownError");
				}
			}
		}
		throw new RpcReadError(method, this.endpointIds, causes);
	}

	/** One-off signed send (deploy, sweep) through viem's fallback transport. */
	send(account: Account, request: SendRequest): Promise<Hash> {
		const transports = this.endpoints.map((endpoint) =>
			http(endpoint.url, { timeout: REQUEST_TIMEOUT_MS, ...HTTP_RETRY }),
		);
		const wallet = createWalletClient({ account, transport: fallback(transports) });
		const { gasPrice, maxFeePerGas, maxPriorityFeePerGas, ...rest } = request;
		if (gasPrice !== undefined)
			return wallet.sendTransaction({ ...rest, gasPrice, chain: undefined });
		return wallet.sendTransaction({ ...rest, maxFeePerGas, maxPriorityFeePerGas, chain: undefined });
	}

	/** Raw JSON-RPC for methods viem does not type (eth_getBlockReceipts, l1Fee receipts). */
	async raw(method: string, params: readonly unknown[]): Promise<unknown> {
		const causes: string[] = [];
		for (let step = 0; step < this.endpoints.length * ROUNDS; step++) {
			const endpoint = this.pick(step);
			try {
				return await rawRequest(endpoint.url, method, params);
			} catch (error) {
				if (error instanceof RpcRejectedError) causes.push(error.name);
				else causes.push(error instanceof Error ? error.name : "UnknownError");
			}
		}
		throw new RpcReadError(method, this.endpointIds, causes);
	}

	private pick(step: number): PoolEndpoint {
		const index = (this.cursor + step) % this.endpoints.length;
		if (step === 0) this.cursor = (this.cursor + 1) % this.endpoints.length;
		return this.endpoints[index] as PoolEndpoint;
	}
}

async function rawRequest(
	url: string,
	method: string,
	params: readonly unknown[],
): Promise<unknown> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const body: unknown = await response.json();
	if (typeof body !== "object" || body === null) throw new MalformedRpcResponseError(method);
	if ("error" in body) throw new RpcRejectedError(method, rpcCodeOf(body.error));
	if (!("result" in body)) throw new MalformedRpcResponseError(method);
	return body.result;
}

function rpcCodeOf(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	return typeof error.code === "number" ? error.code : undefined;
}
