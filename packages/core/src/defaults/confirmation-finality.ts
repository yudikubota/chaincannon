import type { Hash } from "viem";
import type { Receipt } from "../lifecycle-types.js";
import type { RpcBlock } from "../rpc-types.js";
import type { ConfirmationReader } from "./confirmation-read.js";
import { boundedWorkers, completeReceipts } from "./confirmation-receipts.js";
import {
	type FamilyContext,
	observeFinal,
	observeInclusion,
	observeReorg,
	sameReceipt,
	type TrackedFamily,
	validReceipt,
} from "./confirmation-reconcile.js";

const FINALITY_HEIGHT_CONCURRENCY = 4;

interface FinalityCandidate {
	readonly family: TrackedFamily;
	readonly revision: number;
}

export interface FinalityInput {
	readonly chainId: number;
	readonly head: RpcBlock;
	readonly confirmations: number;
	readonly families: readonly TrackedFamily[];
	readonly reader: ConfirmationReader;
	readonly context: (family: TrackedFamily, revision: number) => FamilyContext;
	readonly safely: (family: TrackedFamily, work: () => Promise<void>) => Promise<boolean>;
}

export async function finalizeFamilies(input: FinalityInput): Promise<void> {
	const byHeight = new Map<number, FinalityCandidate[]>();
	for (const family of input.families) {
		const inclusion = family.inclusion;
		if (!inclusion || family.finished) continue;
		if (input.head.number - inclusion.receipt.blockNumber + 1 < input.confirmations) continue;
		const height = inclusion.receipt.blockNumber;
		const candidates = byHeight.get(height) ?? [];
		candidates.push({ family, revision: family.revision });
		byHeight.set(height, candidates);
	}
	await boundedWorkers([...byHeight], FINALITY_HEIGHT_CONCURRENCY, async ([height, candidates]) => {
		const [canonical, batch] = await Promise.all([
			input.reader.block(input.chainId, height),
			input.reader.blockReceipts(input.chainId, height),
		]);
		const block = canonical?.value;
		if (!block) return;
		const complete = completeReceipts(
			batch?.value,
			candidates
				.map((candidate) => candidate.family.inclusion?.receipt.transactionHash)
				.filter((hash): hash is Hash => hash !== undefined),
			block.hash,
			height,
		);
		await boundedWorkers(candidates, input.reader.maxConcurrency, async (candidate) => {
			await input.safely(candidate.family, () =>
				finalizeCandidate(input, candidate, block, complete),
			);
		});
	});
}

async function finalizeCandidate(
	input: FinalityInput,
	candidate: FinalityCandidate,
	canonical: RpcBlock,
	complete: ReadonlyMap<Hash, Receipt> | undefined,
): Promise<void> {
	const context = input.context(candidate.family, candidate.revision);
	if (!context.current()) return;
	const inclusion = candidate.family.inclusion;
	if (!inclusion) return;
	const hash = inclusion.receipt.transactionHash;
	const result = complete ? undefined : await input.reader.receipt(input.chainId, hash);
	if (!context.current() || (!complete && !result)) return;
	const receipt = complete ? complete.get(hash) : result?.value;
	if (receipt === undefined) return;
	if (receipt === null) {
		if (canonical.hash !== inclusion.receipt.blockHash) await observeReorg(context);
		return;
	}
	if (!validReceipt(receipt, hash)) return;
	if (!sameReceipt(inclusion.receipt, receipt)) {
		await observeMoved(input, context, receipt);
		return;
	}
	if (canonical.hash !== receipt.blockHash) {
		await observeReorg(context);
		return;
	}
	await observeFinal(context, input.head);
}

async function observeMoved(
	input: FinalityInput,
	context: FamilyContext,
	receipt: Receipt,
): Promise<void> {
	const block = await input.reader.block(input.chainId, receipt.blockNumber);
	if (!context.current() || !block?.value) return;
	await observeInclusion(context, receipt, block);
}
