import type { Hash } from "viem";
import type { Receipt } from "../lifecycle-types.js";
import type { RpcReadResult } from "../rpc-types.js";
import type { ConfirmationReader } from "./confirmation-read.js";
import { boundedWorkers, completeReceipts } from "./confirmation-receipts.js";
import {
	type FamilyContext,
	observeInclusion,
	scheduleFallback,
	type TrackedFamily,
	validReceipt,
} from "./confirmation-reconcile.js";

export const MAX_CATCHUP_BLOCKS = 64;

const BLOCK_SCAN_CONCURRENCY = 4;

interface BlockMatch {
	readonly hash: Hash;
	readonly family: TrackedFamily;
	readonly revision: number;
}

export interface BlockScanInput {
	readonly chainId: number;
	readonly headHeight: number;
	readonly previousHeight: number | undefined;
	readonly reader: ConfirmationReader;
	readonly owners: ReadonlyMap<Hash, TrackedFamily>;
	readonly context: (family: TrackedFamily, revision: number) => FamilyContext;
	readonly safely: (family: TrackedFamily, work: () => Promise<void>) => Promise<boolean>;
}

export interface BlockScanResult {
	readonly processedHeight: number;
	readonly missedRange: boolean;
	readonly rangeFailed: boolean;
}

export async function scanBlocks(input: BlockScanInput): Promise<BlockScanResult> {
	const previous = input.previousHeight ?? input.headHeight - 1;
	if (input.previousHeight !== undefined && input.headHeight <= previous)
		return { processedHeight: previous, missedRange: false, rangeFailed: false };
	const gap = input.headHeight - previous;
	const missedRange = gap > MAX_CATCHUP_BLOCKS;
	const firstHeight = missedRange
		? Math.max(0, input.headHeight - MAX_CATCHUP_BLOCKS + 1)
		: previous + 1;
	// Only the contiguous successful prefix counts as scanned; no new height starts after a failure.
	const heights = Array.from(
		{ length: input.headHeight - firstHeight + 1 },
		(_, i) => firstHeight + i,
	);
	const done = new Set<number>();
	let failed = false;
	await boundedWorkers(
		heights,
		BLOCK_SCAN_CONCURRENCY,
		async (height) => {
			const block = await input.reader.block(input.chainId, height);
			if (!block?.value || !(await processBlock(input, block))) {
				failed = true;
				return;
			}
			done.add(height);
		},
		() => failed,
	);
	let processedHeight = firstHeight - 1;
	while (done.has(processedHeight + 1)) processedHeight++;
	return { processedHeight, missedRange, rangeFailed: processedHeight < input.headHeight };
}

async function processBlock(
	input: BlockScanInput,
	block: RpcReadResult<"eth_getBlockByNumber">,
): Promise<boolean> {
	const value = block.value;
	if (!value) return false;
	const matches: BlockMatch[] = [];
	for (const hash of value.transactions) {
		const family = input.owners.get(hash);
		if (family) matches.push({ hash, family, revision: family.revision });
	}
	if (matches.length === 0) return true;
	const batch =
		matches.length > 1 ? await input.reader.blockReceipts(input.chainId, value.number) : undefined;
	const completeBatch = completeReceipts(
		batch?.value,
		matches.map((match) => match.hash),
		value.hash,
		value.number,
	);
	// A match skipped because its family is busy leaves the height unscanned for the next sweep.
	let skipped = false;
	await boundedWorkers(matches, input.reader.maxConcurrency, async (match) => {
		const ran = await input.safely(match.family, async () => {
			const context = input.context(match.family, match.revision);
			const receipt = completeBatch?.get(match.hash) ?? (await readMatchedReceipt(input, match));
			if (receipt?.blockNumber === value.number) await observeInclusion(context, receipt, block);
			if (receipt?.blockNumber !== value.number && context.current())
				scheduleFallback(match.family, value.number, context.now());
		});
		if (!ran) skipped = true;
	});
	return !skipped;
}

async function readMatchedReceipt(
	input: BlockScanInput,
	match: BlockMatch,
): Promise<Receipt | undefined> {
	const result = await input.reader.receipt(input.chainId, match.hash);
	const receipt = result?.value;
	return validReceipt(receipt, match.hash) ? receipt : undefined;
}
