import { DEFAULT_BASE_FEE_MULTIPLIER } from "../defaults-constants.js";
import { InvalidTransactionError } from "../error-classes.js";
import { RpcRequestError } from "../error-rpc.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { RpcExecutor } from "../interfaces/rpc-executor.js";
import type { InternalFeeQuote, ResolvedFees, WalletIdentity } from "../lifecycle-types.js";
import type { RpcBlock } from "../rpc-types.js";
import { runSharedRead, waitForShared } from "./transaction-preparer-control.js";

// A newer head leaves a quote current while its base fee rose at most one block's EIP-1559 maximum (12.5%).
const HEAD_DRIFT_NUMERATOR = 9n;
const HEAD_DRIFT_DENOMINATOR = 8n;

/** Legacy quotes stale on any newer head; EIP-1559 quotes only on a base-fee rise beyond one block's drift. */
function coversHead(quote: InternalFeeQuote, head: RpcBlock | undefined): boolean {
	if (!head || head.number <= quote.blockNumber) return true;
	if (quote.baseFeePerGas === undefined || head.baseFeePerGas === undefined) return false;
	return head.baseFeePerGas * HEAD_DRIFT_DENOMINATOR <= quote.baseFeePerGas * HEAD_DRIFT_NUMERATOR;
}

interface FeeSourceOptions {
	readonly clock: Clock;
	readonly rpc: RpcExecutor;
	readonly ttlMs: number;
	readonly fallbackPriorityFeePerGasWei?: bigint;
}

export class FeeQuoteSource {
	private readonly heads = new Map<number, Promise<RpcBlock>>();
	private readonly quotes = new Map<number, InternalFeeQuote>();
	private readonly refreshes = new Map<string, Promise<InternalFeeQuote>>();
	private readonly generations = new Map<number, number>();
	private readonly observedHeads = new Map<number, RpcBlock>();

	constructor(private readonly options: FeeSourceOptions) {}

	async quote(
		wallet: WalletIdentity,
		control: OperationControl,
		forceRefresh = false,
	): Promise<InternalFeeQuote> {
		const observed = await waitForShared(this.latest(wallet), control, this.options.clock);
		const previous = this.observedHeads.get(wallet.chainId);
		const head = previous && previous.number >= observed.number ? previous : observed;
		if (!previous || observed.number > previous.number)
			this.observedHeads.set(wallet.chainId, head);
		const cached = this.quotes.get(wallet.chainId);
		if (
			!forceRefresh &&
			cached !== undefined &&
			coversHead(cached, head) &&
			cached.expiresAtMs > this.options.clock.now()
		)
			return cached;
		const generation = this.generations.get(wallet.chainId) ?? 0;
		const key = `${wallet.chainId}:${head.hash}:${generation}`;
		let refresh = this.refreshes.get(key);
		if (!refresh) {
			refresh = this.refresh(wallet, head, generation);
			this.refreshes.set(key, refresh);
			void refresh.then(
				() => this.refreshes.delete(key),
				() => this.refreshes.delete(key),
			);
		}
		return waitForShared(refresh, control, this.options.clock);
	}

	invalidate(chainId: number): void {
		this.quotes.delete(chainId);
		this.generations.set(chainId, (this.generations.get(chainId) ?? 0) + 1);
	}

	generation(chainId: number): number {
		return this.generations.get(chainId) ?? 0;
	}

	isCurrent(chainId: number, quote: InternalFeeQuote): boolean {
		return (
			coversHead(quote, this.observedHeads.get(chainId)) &&
			this.options.clock.now() < quote.expiresAtMs
		);
	}

	private async latest(wallet: WalletIdentity): Promise<RpcBlock> {
		const pending = this.heads.get(wallet.chainId);
		if (pending) return pending;
		const fetch = runSharedRead(this.options.clock, (control) =>
			this.options.rpc.read({
				method: "eth_getBlockByNumber",
				params: ["latest"],
				routing: { chainId: wallet.chainId, wallet: wallet.address },
				control,
			}),
		).then((result) => {
			if (!result.value) throw new InvalidTransactionError({ field: "block", reason: "missing" });
			return result.value;
		});
		this.heads.set(wallet.chainId, fetch);
		void fetch.then(
			() => this.heads.delete(wallet.chainId),
			() => this.heads.delete(wallet.chainId),
		);
		return fetch;
	}

	private async refresh(
		wallet: WalletIdentity,
		head: RpcBlock,
		generation: number,
	): Promise<InternalFeeQuote> {
		let fees: ResolvedFees;
		if (head.baseFeePerGas === undefined) {
			const price = await runSharedRead(this.options.clock, (control) =>
				this.options.rpc.read({
					method: "eth_gasPrice",
					params: [],
					routing: { chainId: wallet.chainId, wallet: wallet.address },
					control,
				}),
			);
			fees = { type: "legacy", gasPrice: price.value };
		} else {
			const tip = await this.priority(wallet, head.baseFeePerGas);
			fees = {
				type: "eip1559",
				maxPriorityFeePerGas: tip,
				maxFeePerGas: DEFAULT_BASE_FEE_MULTIPLIER * head.baseFeePerGas + tip,
			};
		}
		const quotedAtMs = this.options.clock.now();
		const quote: InternalFeeQuote = {
			fees,
			blockNumber: head.number,
			blockHash: head.hash,
			quotedAtMs,
			expiresAtMs: quotedAtMs + this.options.ttlMs,
			baseFeePerGas: head.baseFeePerGas,
		};
		if ((this.generations.get(wallet.chainId) ?? 0) === generation)
			this.quotes.set(wallet.chainId, quote);
		return quote;
	}

	private async priority(wallet: WalletIdentity, baseFee: bigint): Promise<bigint> {
		try {
			const result = await runSharedRead(this.options.clock, (control) =>
				this.options.rpc.read({
					method: "eth_maxPriorityFeePerGas",
					params: [],
					routing: { chainId: wallet.chainId, wallet: wallet.address },
					control,
				}),
			);
			return result.value;
		} catch (error) {
			if (
				!(
					error instanceof RpcRequestError &&
					error.details.kind === "rejected" &&
					error.details.rpcCode === -32601
				)
			)
				throw error;
			if (this.options.fallbackPriorityFeePerGasWei !== undefined)
				return this.options.fallbackPriorityFeePerGasWei;
			const price = await runSharedRead(this.options.clock, (control) =>
				this.options.rpc.read({
					method: "eth_gasPrice",
					params: [],
					routing: { chainId: wallet.chainId, wallet: wallet.address },
					control,
				}),
			);
			const derived = price.value - baseFee;
			if (derived >= 0n) return derived;
			throw error;
		}
	}
}
