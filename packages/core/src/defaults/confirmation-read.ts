import type { Hash } from "viem";
import type { ConfirmationTrackerOptions } from "../interfaces/confirmation-tracker.js";
import type { RpcReadInput, RpcReadMethod, RpcReadResult } from "../rpc-types.js";

export class ConfirmationReader {
	private active = 0;
	private readonly waiters: Array<(slot: boolean) => void> = [];
	private readonly controllers = new Set<AbortController>();
	private readonly pendingHashes = new Map<Hash, symbol>();

	constructor(
		private readonly options: ConfirmationTrackerOptions,
		private readonly stopSignal: AbortSignal,
	) {}

	get pendingHashCount(): number {
		return this.pendingHashes.size;
	}

	get maxConcurrency(): number {
		return this.options.maxReadConcurrency;
	}

	async block(chainId: number, height: number | "latest") {
		const result = await this.read({
			method: "eth_getBlockByNumber",
			params: [height],
			routing: { chainId },
		});
		if (typeof height === "number" && result?.value?.number !== height) return undefined;
		return result;
	}

	receipt(chainId: number, hash: Hash) {
		return this.read(
			{
				method: "eth_getTransactionReceipt",
				params: [hash],
				routing: { chainId },
			},
			hash,
		);
	}

	blockReceipts(chainId: number, height: number) {
		return this.read({
			method: "eth_getBlockReceipts",
			params: [height],
			routing: { chainId },
		});
	}

	forgetHashes(hashes: readonly Hash[]): void {
		for (const hash of hashes) this.pendingHashes.delete(hash);
	}

	abortAll(): void {
		for (const wake of this.waiters.splice(0)) wake(false);
		for (const controller of this.controllers) controller.abort();
	}

	// Callers beyond the concurrency cap queue (FIFO); release hands its slot straight to the next waiter.
	private async acquire(): Promise<boolean> {
		if (this.stopSignal.aborted) return false;
		if (this.active < this.options.maxReadConcurrency) {
			this.active++;
			return true;
		}
		return new Promise<boolean>((resolve) => this.waiters.push(resolve));
	}

	private release(): void {
		const next = this.waiters.shift();
		if (next) next(true);
		else this.active--;
	}

	private async read<M extends RpcReadMethod>(
		input: Omit<RpcReadInput<M>, "control">,
		hash?: Hash,
	): Promise<RpcReadResult<M> | undefined> {
		if (hash && this.pendingHashes.has(hash)) return undefined;
		const token = Symbol();
		if (hash) this.pendingHashes.set(hash, token);
		if (!(await this.acquire())) {
			if (hash && this.pendingHashes.get(hash) === token) this.pendingHashes.delete(hash);
			return undefined;
		}
		const controller = new AbortController();
		this.controllers.add(controller);
		const deadlineMs = this.options.clock.now() + this.options.readTimeoutMs;
		const request = this.request(input, controller, deadlineMs).finally(() => {
			this.release();
			this.controllers.delete(controller);
			if (hash && this.pendingHashes.get(hash) === token) this.pendingHashes.delete(hash);
		});
		const timeout = this.timeout(controller);
		const result = await Promise.race([request, timeout]);
		controller.abort();
		return result;
	}

	private async request<M extends RpcReadMethod>(
		input: Omit<RpcReadInput<M>, "control">,
		controller: AbortController,
		deadlineMs: number,
	): Promise<RpcReadResult<M> | undefined> {
		try {
			return await this.options.rpc.read({
				...input,
				control: { signal: controller.signal, deadlineMs },
			});
		} catch {
			return undefined;
		}
	}

	private async timeout(controller: AbortController): Promise<undefined> {
		try {
			await this.options.clock.sleep({
				durationMs: this.options.readTimeoutMs,
				signal: controller.signal,
			});
		} catch {
			// Read completion or shutdown cancels this deadline.
		}
		return undefined;
	}
}
