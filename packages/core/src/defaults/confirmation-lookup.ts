import type { ConfirmationReader } from "./confirmation-read.js";
import {
	type FamilyContext,
	observeInclusion,
	observeReorg,
	scheduleFallback,
	validReceipt,
} from "./confirmation-reconcile.js";

/** Per-hash fallback: find an inclusion the block scan has not reported, or notice that it vanished. */
export async function lookupFamily(
	reader: ConfirmationReader,
	context: FamilyContext,
	headHeight: number | undefined,
	nowMs: number,
): Promise<void> {
	const { family } = context;
	let found = false;
	for (const hash of family.ref.hashes) {
		if (!context.current()) return;
		const result = await reader.receipt(family.ref.chainId, hash);
		if (!context.current()) return;
		const receipt = result?.value;
		if (!validReceipt(receipt, hash)) continue;
		const block = await reader.block(family.ref.chainId, receipt.blockNumber);
		if (!context.current() || !block?.value) continue;
		await observeInclusion(context, receipt, block);
		found = true;
		break;
	}
	if (!context.current()) return;
	if (!found && family.inclusion) await confirmDisappearance(reader, context);
	if (context.current()) scheduleFallback(family, headHeight ?? family.lastFallbackHeight, nowMs);
}

async function confirmDisappearance(
	reader: ConfirmationReader,
	context: FamilyContext,
): Promise<void> {
	const inclusion = context.family.inclusion;
	if (!inclusion) return;
	const canonical = await reader.block(context.family.ref.chainId, inclusion.receipt.blockNumber);
	if (!context.current() || !canonical?.value) return;
	if (canonical.value.hash !== inclusion.receipt.blockHash) await observeReorg(context);
}
