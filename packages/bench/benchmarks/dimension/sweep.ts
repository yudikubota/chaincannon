import type { Address } from "viem";
import type { Account } from "viem/accounts";
import { estimateL1Fee } from "viem/op-stack";
import { mapLimit, mapLimitSettled } from "../lib/map-limit.js";
import type { ChainMeta } from "../lib/types.js";
import type { ReadPool, SendRequest } from "./read-pool.js";

const GAS_HEADROOM_BPS = 12_000n;
const L1_HEADROOM_BPS = 13_000n;
const BPS = 10_000n;

const SWEEP_CONCURRENCY = 4;

export interface SweepOutcome {
	readonly wallet: Address;
	readonly status: "swept" | "dust" | "failed";
	readonly sweptWei: bigint;
}

export interface SweepSummary {
	readonly outcomes: SweepOutcome[];
	readonly totalSweptWei: bigint;
	readonly leftoverWei: bigint;
}

interface SweepContext {
	readonly pool: ReadPool;
	readonly meta: ChainMeta;
	readonly treasury: Address;
}

interface FeeCaps {
	readonly fees: Pick<SendRequest, "gasPrice" | "maxFeePerGas" | "maxPriorityFeePerGas">;
	readonly capWei: bigint;
}

/** Returns each wallet's balance minus the transfer's own gas (cap-based) to the treasury. */
export async function sweepWallets(
	context: SweepContext,
	wallets: readonly Account[],
): Promise<SweepSummary> {
	const caps = await quoteFeeCaps(context.pool);
	const settled = await mapLimitSettled(wallets, SWEEP_CONCURRENCY, (wallet) =>
		sweepOne(context, wallet, caps),
	);
	const outcomes = settled.map((entry, index): SweepOutcome => {
		if (entry.status === "fulfilled") return entry.value;
		return { wallet: (wallets[index] as Account).address, status: "failed", sweptWei: 0n };
	});
	const balances = await mapLimit(wallets, SWEEP_CONCURRENCY, (wallet) =>
		context.pool.read("getBalance", (c) => c.getBalance({ address: wallet.address })),
	);
	return {
		outcomes,
		totalSweptWei: outcomes.reduce((sum, outcome) => sum + outcome.sweptWei, 0n),
		leftoverWei: balances.reduce((sum, balance) => sum + balance, 0n),
	};
}

async function quoteFeeCaps(pool: ReadPool): Promise<FeeCaps> {
	const eip1559 = await pool
		.read("estimateFeesPerGas", (client) => client.estimateFeesPerGas())
		.catch(() => undefined);
	if (eip1559?.maxFeePerGas !== undefined && eip1559.maxPriorityFeePerGas !== undefined)
		return {
			fees: {
				maxFeePerGas: eip1559.maxFeePerGas,
				maxPriorityFeePerGas: eip1559.maxPriorityFeePerGas,
			},
			capWei: eip1559.maxFeePerGas,
		};
	const gasPrice = await pool.read("getGasPrice", (client) => client.getGasPrice());
	return { fees: { gasPrice }, capWei: gasPrice };
}

async function sweepOne(
	context: SweepContext,
	wallet: Account,
	caps: FeeCaps,
): Promise<SweepOutcome> {
	const { pool, treasury } = context;
	const balance = await pool.read("getBalance", (c) => c.getBalance({ address: wallet.address }));
	if (balance === 0n) return { wallet: wallet.address, status: "dust", sweptWei: 0n };
	const gas = await estimateTransferGas(pool, wallet.address, treasury);
	const l1Fee = context.meta.l1Fee ? await estimateL1(pool, wallet.address, treasury, balance) : 0n;
	const costWei = gas * caps.capWei + l1Fee;
	if (balance <= costWei) return { wallet: wallet.address, status: "dust", sweptWei: 0n };
	const hash = await pool.send(wallet, { to: treasury, value: balance - costWei, gas, ...caps.fees });
	const receipt = await pool.read("waitForTransactionReceipt", (c) =>
		c.waitForTransactionReceipt({ hash, timeout: 180_000 }),
	);
	const status = receipt.status === "success" ? "swept" : "failed";
	return { wallet: wallet.address, status, sweptWei: status === "swept" ? balance - costWei : 0n };
}

async function estimateTransferGas(pool: ReadPool, from: Address, to: Address): Promise<bigint> {
	const gas = await pool.read("estimateGas", (c) => c.estimateGas({ account: from, to, value: 1n }));
	return (gas * GAS_HEADROOM_BPS) / BPS;
}

async function estimateL1(
	pool: ReadPool,
	account: Address,
	to: Address,
	value: bigint,
): Promise<bigint> {
	const fee = await pool.read("estimateL1Fee", (c) => estimateL1Fee(c, { account, to, value, chain: undefined }));
	return (fee * L1_HEADROOM_BPS) / BPS;
}
