import type { Hash } from "viem";
import type { Receipt } from "../lifecycle-types.js";

export function completeReceipts(
	batch: readonly Receipt[] | undefined,
	hashes: readonly Hash[],
	blockHash: Hash,
	blockNumber: number,
): Map<Hash, Receipt> | undefined {
	if (!batch) return undefined;
	const receipts = new Map(batch.map((receipt) => [receipt.transactionHash, receipt]));
	for (const hash of hashes) {
		const receipt = receipts.get(hash);
		if (!receipt || receipt.blockHash !== blockHash || receipt.blockNumber !== blockNumber)
			return undefined;
	}
	return receipts;
}

export async function boundedWorkers<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
	shouldStop: () => boolean = () => false,
): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length && !shouldStop()) {
			const item = items[next++];
			if (item !== undefined) await work(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
