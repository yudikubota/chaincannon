import { randomUUID } from "node:crypto";
import type { ChainCannonPlugin, PluginContext, WalletSigner } from "@chaincannon/bench";
import { DefaultCancellationFactory, SystemClock } from "@chaincannon/core/advanced";
import { createPublicClient, fallback, http } from "viem";
import { mapLimit } from "./map-limit.js";
import { BenchmarkConfigurationError, type ChainConfig } from "./types.js";

export interface SeedInput {
	readonly chain: ChainConfig;
	readonly wallets: readonly WalletSigner[];
	readonly fundingPerWallet: bigint;
	/** Per-wallet target balances aligned with `wallets`; defaults to `fundingPerWallet`. */
	readonly targets?: readonly bigint[];
	/** Parallel top-ups; must not exceed the cannon's `maintenanceSlots`. Default 1. */
	readonly concurrency?: number;
}

export interface SeedResult {
	readonly funded: number;
	readonly failed: number;
}

interface TopUp {
	readonly wallet: WalletSigner;
	readonly amountWei: bigint;
}

/**
 * Treasury top-ups use core maintenance submissions. Only balance reads go
 * directly to an RPC endpoint; core owns signing, nonce, broadcast, and tracking.
 */
export function createWalletSeeder(): {
	plugin: ChainCannonPlugin;
	seed: (input: SeedInput) => Promise<SeedResult>;
} {
	let context: PluginContext | undefined;
	const plugin: ChainCannonPlugin = (registered) => {
		context = registered;
		return () => {
			context = undefined;
		};
	};

	return {
		plugin,
		seed: async (input) => {
			const active = context;
			if (!active) throw new BenchmarkConfigurationError("Wallet seeder is not registered");
			const topUps = await planTopUps(input);
			const clock = new SystemClock();
			const cancellation = new DefaultCancellationFactory({ clock });
			const scope = cancellation.create({ deadlineMs: clock.now() + 120_000 * topUps.length });
			try {
				const outcomes = await runPool(topUps, input.concurrency ?? 1, async (topUp) => {
					const ref = await active.submitMaintenance({
						operationId: `seed:${randomUUID()}`,
						request: { to: topUp.wallet.address, value: topUp.amountWei },
						control: scope.control,
					});
					const final = await active.waitForConfirmation(ref, { signal: scope.control.signal });
					if (final.finality.receipt.status !== 1)
						throw new BenchmarkConfigurationError("Treasury top-up reverted");
				});
				const failed = outcomes.filter((outcome) => outcome.status === "rejected").length;
				return { funded: outcomes.length - failed, failed };
			} finally {
				scope.dispose();
			}
		},
	};
}

async function planTopUps(input: SeedInput): Promise<TopUp[]> {
	const urls = input.chain.rpcEndpoints.map((endpoint) => endpoint.url);
	if (urls.length === 0) throw new BenchmarkConfigurationError("No RPC endpoint configured");
	const client = createPublicClient({
		transport: fallback(urls.map((url) => http(url, { retryCount: 2, retryDelay: 400 }))),
	});
	const balances = await mapLimit(input.wallets, 4, (wallet) =>
		client.getBalance({ address: wallet.address }),
	);
	const topUps: TopUp[] = [];
	input.wallets.forEach((wallet, index) => {
		const target = input.targets?.[index] ?? input.fundingPerWallet;
		const balance = balances[index] ?? 0n;
		if (balance < target) topUps.push({ wallet, amountWei: target - balance });
	});
	return topUps;
}

async function runPool<T>(
	items: readonly T[],
	concurrency: number,
	task: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
	const results: PromiseSettledResult<void>[] = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const item = items[next++] as T;
			results.push(await task(item).then(fulfilled, rejected));
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
	return results;
}

const fulfilled = (): PromiseSettledResult<void> => ({ status: "fulfilled", value: undefined });
const rejected = (reason: unknown): PromiseSettledResult<void> => ({ status: "rejected", reason });
