import { RpcReadError } from "./errors.js";
import type { MaintenanceTotals, MintRecord } from "./recorder.js";
import type { ReadPool } from "./read-pool.js";

const BLOCK_CONCURRENCY = 4;

export interface CostSummary {
	readonly mintTxCount: number;
	readonly mintExecutionWei: string;
	/** Null when the chain's receipts do not expose an L1 fee. */
	readonly mintL1FeeWei: string | null;
	readonly l1FeeReceiptsRead: number;
	readonly mintTotalWei: string;
	readonly perMintWei: string;
	readonly deployWei: string;
	readonly maintenanceTxCount: number;
	readonly maintenanceWei: string;
	readonly totalWei: string;
	/** Treasury plus wallets, before funding minus after the sweep; includes sweep gas. */
	readonly netBalanceDeltaWei: string;
}

export interface CostInput {
	readonly mints: readonly MintRecord[];
	readonly maintenance: MaintenanceTotals;
	readonly deployWei: bigint;
	readonly l1Fees?: { totalWei: bigint; receiptsRead: number };
	readonly netBalanceDeltaWei: bigint;
}

export function summarizeCost(input: CostInput): CostSummary {
	const execution = input.mints.reduce(
		(sum, mint) => sum + mint.gasUsed * mint.effectiveGasPriceWei,
		0n,
	);
	const l1 = input.l1Fees?.totalWei ?? 0n;
	const mintTotal = execution + l1;
	const count = BigInt(input.mints.length);
	const total = mintTotal + input.maintenance.gasCostWei + input.deployWei;
	return {
		mintTxCount: input.mints.length,
		mintExecutionWei: execution.toString(),
		mintL1FeeWei: input.l1Fees ? l1.toString() : null,
		l1FeeReceiptsRead: input.l1Fees?.receiptsRead ?? 0,
		mintTotalWei: mintTotal.toString(),
		perMintWei: (count > 0n ? mintTotal / count : 0n).toString(),
		deployWei: input.deployWei.toString(),
		maintenanceTxCount: input.maintenance.count,
		maintenanceWei: input.maintenance.gasCostWei.toString(),
		totalWei: total.toString(),
		netBalanceDeltaWei: input.netBalanceDeltaWei.toString(),
	};
}

/** Reads OP-stack `l1Fee` from raw receipts, per block when the provider supports it. */
export async function collectL1Fees(
	pool: ReadPool,
	mints: readonly MintRecord[],
): Promise<{ totalWei: bigint; receiptsRead: number }> {
	const byBlock = new Map<number, Set<string>>();
	for (const mint of mints) {
		const hashes = byBlock.get(mint.blockNumber) ?? new Set<string>();
		hashes.add(mint.hash.toLowerCase());
		byBlock.set(mint.blockNumber, hashes);
	}
	const entries = [...byBlock.entries()];
	let totalWei = 0n;
	let receiptsRead = 0;
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < entries.length) {
			const [block, hashes] = entries[next++] as [number, Set<string>];
			const fees = await l1FeesForBlock(pool, block, hashes);
			for (const fee of fees) {
				totalWei += fee;
				receiptsRead++;
			}
		}
	};
	await Promise.all(Array.from({ length: BLOCK_CONCURRENCY }, worker));
	return { totalWei, receiptsRead };
}

async function l1FeesForBlock(
	pool: ReadPool,
	block: number,
	hashes: ReadonlySet<string>,
): Promise<bigint[]> {
	const receipts = await blockReceipts(pool, block);
	if (receipts) return receipts.filter((r) => hashes.has(r.hash)).map((r) => r.l1Fee);
	const fees = await Promise.all([...hashes].map((hash) => singleReceiptFee(pool, hash)));
	return fees.filter((fee): fee is bigint => fee !== undefined);
}

interface ReceiptFee {
	readonly hash: string;
	readonly l1Fee: bigint;
}

async function blockReceipts(pool: ReadPool, block: number): Promise<ReceiptFee[] | undefined> {
	try {
		const raw = await pool.raw("eth_getBlockReceipts", [`0x${block.toString(16)}`]);
		if (!Array.isArray(raw)) return undefined;
		return raw.map(toReceiptFee).filter((fee): fee is ReceiptFee => fee !== undefined);
	} catch (error) {
		if (error instanceof RpcReadError) return undefined;
		throw error;
	}
}

async function singleReceiptFee(pool: ReadPool, hash: string): Promise<bigint | undefined> {
	const raw = await pool.raw("eth_getTransactionReceipt", [hash]);
	return toReceiptFee(raw)?.l1Fee;
}

function toReceiptFee(raw: unknown): ReceiptFee | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const hash = "transactionHash" in raw ? raw.transactionHash : undefined;
	const l1Fee = "l1Fee" in raw ? raw.l1Fee : undefined;
	if (typeof hash !== "string" || typeof l1Fee !== "string") return undefined;
	return { hash: hash.toLowerCase(), l1Fee: BigInt(l1Fee) };
}
