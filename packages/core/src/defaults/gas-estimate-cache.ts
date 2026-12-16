import { keccak256 } from "viem";
import type { EstimateCacheOptions } from "../interfaces/transaction-preparer.js";
import type { PreparedIntent } from "../lifecycle-types.js";

interface EstimateEntry {
	readonly gas: bigint;
	readonly expiresAtMs: number;
}

export class GasEstimateCache {
	private readonly entries = new Map<string, EstimateEntry>();
	private readonly pending = new Map<string, Promise<bigint>>();
	private readonly heads = new Map<number, string>();

	constructor(private readonly options: EstimateCacheOptions) {}

	async estimate(input: {
		readonly intent: Omit<PreparedIntent, "gas">;
		readonly blockHash: string;
		readonly nowMs: number;
		readonly load: () => Promise<bigint>;
	}): Promise<bigint> {
		const { intent } = input;
		if (this.heads.get(intent.chainId) !== input.blockHash) {
			this.invalidateChain(intent.chainId);
			this.heads.set(intent.chainId, input.blockHash);
		}
		const key = estimateKey(intent, input.blockHash);
		const cached = this.entries.get(key);
		if (this.options.enabled && cached && cached.expiresAtMs > input.nowMs) return cached.gas;
		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight;
		if (this.pending.size >= this.options.maxEntries) return input.load();
		const promise = input.load();
		this.pending.set(key, promise);
		try {
			const gas = await promise;
			if (
				this.options.enabled &&
				this.options.maxEntries > 0 &&
				this.options.ttlMs > 0 &&
				this.heads.get(intent.chainId) === input.blockHash
			) {
				this.entries.delete(key);
				this.entries.set(key, { gas, expiresAtMs: input.nowMs + this.options.ttlMs });
				this.trim();
			}
			return gas;
		} finally {
			this.pending.delete(key);
		}
	}

	size(): number {
		return this.entries.size;
	}

	inFlightSize(): number {
		return this.pending.size;
	}

	private invalidateChain(chainId: number): void {
		for (const key of this.entries.keys()) {
			if (key.startsWith(`${chainId}:`)) this.entries.delete(key);
		}
	}

	private trim(): void {
		while (this.entries.size > this.options.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) return;
			this.entries.delete(oldest);
		}
	}
}

function estimateKey(intent: Omit<PreparedIntent, "gas">, blockHash: string): string {
	const feeKey =
		intent.fees.type === "legacy"
			? `legacy:${intent.fees.gasPrice}`
			: `eip1559:${intent.fees.maxFeePerGas}:${intent.fees.maxPriorityFeePerGas}`;
	return `${intent.chainId}:${blockHash}:${intent.address.toLowerCase()}:${intent.to.toLowerCase()}:${intent.value}:${keccak256(intent.data)}:${feeKey}`;
}
