import type { Hash } from "viem";
import type {
	ConfirmationObservation,
	TrackOperation,
} from "../interfaces/confirmation-tracker.js";
import type {
	ChainHead,
	InternalInclusionEvidence,
	Receipt,
	SubmissionRef,
} from "../lifecycle-types.js";
import type { RpcReadResult } from "../rpc-types.js";

export const FALLBACK_INITIAL_MS = 2_000;
export const FALLBACK_MAX_MS = 30_000;
export const FALLBACK_AFTER_BLOCKS = 3;

export interface TrackedFamily {
	ref: SubmissionRef;
	revision: number;
	deadlineMs: number;
	expired: boolean;
	inclusion?: InternalInclusionEvidence;
	finished: boolean;
	busy: boolean;
	needsInitialLookup: boolean;
	lastFallbackHeight: number;
	nextFallbackAtMs: number;
	fallbackDelayMs: number;
}

export interface FamilyContext {
	readonly family: TrackedFamily;
	readonly revision: number;
	readonly current: () => boolean;
	readonly emit: (observation: ConfirmationObservation) => Promise<boolean>;
	readonly now: () => number;
}

export function createFamily(input: TrackOperation, now: number): TrackedFamily {
	return {
		ref: input.ref,
		revision: input.revision,
		deadlineMs: input.trackingDeadlineMs,
		expired: input.expired,
		inclusion: input.inclusion,
		finished: false,
		busy: false,
		needsInitialLookup: !input.inclusion,
		lastFallbackHeight: -1,
		nextFallbackAtMs: now + FALLBACK_INITIAL_MS,
		fallbackDelayMs: FALLBACK_INITIAL_MS,
	};
}

export function updateFamily(family: TrackedFamily, input: TrackOperation, now: number): void {
	const newHashes = input.ref.hashes.some((hash) => !family.ref.hashes.includes(hash));
	const higherRevision = input.revision > family.revision;
	family.ref = input.ref;
	family.deadlineMs = Math.min(family.deadlineMs, input.trackingDeadlineMs);
	family.expired ||= input.expired;
	if (higherRevision) {
		family.revision = input.revision;
		family.finished = false;
		family.inclusion = input.inclusion;
		if (!input.inclusion) {
			family.needsInitialLookup = true;
			family.nextFallbackAtMs = now;
		}
	}
	if (!newHashes) return;
	family.needsInitialLookup = true;
	family.nextFallbackAtMs = now;
}

export function shouldFallback(
	family: TrackedFamily,
	headHeight: number | undefined,
	now: number,
	missedRange: boolean,
): boolean {
	if (family.finished || now < family.nextFallbackAtMs) return false;
	if (family.needsInitialLookup || missedRange) return true;
	if (family.inclusion || headHeight === undefined) return false;
	return headHeight - family.lastFallbackHeight >= FALLBACK_AFTER_BLOCKS;
}

export function scheduleFallback(family: TrackedFamily, height: number, now: number): void {
	family.needsInitialLookup = false;
	family.lastFallbackHeight = height;
	family.nextFallbackAtMs = now + family.fallbackDelayMs;
	family.fallbackDelayMs = Math.min(family.fallbackDelayMs * 2, FALLBACK_MAX_MS);
}

export function validReceipt(receipt: Receipt | null | undefined, hash: Hash): receipt is Receipt {
	return receipt !== null && receipt !== undefined && receipt.transactionHash === hash;
}

export function sameReceipt(left: Receipt | undefined, right: Receipt): boolean {
	return (
		left?.transactionHash === right.transactionHash &&
		left.blockNumber === right.blockNumber &&
		left.blockHash === right.blockHash &&
		left.status === right.status
	);
}

export async function observeInclusion(
	context: FamilyContext,
	receipt: Receipt,
	block: RpcReadResult<"eth_getBlockByNumber">,
): Promise<void> {
	if (!context.current() || !block.value || block.value.hash !== receipt.blockHash) return;
	if (sameReceipt(context.family.inclusion?.receipt, receipt)) return;
	const evidence: InternalInclusionEvidence = {
		receipt,
		blockTimestampSeconds: block.value.timestampSeconds,
		observedAtMs: context.now(),
		endpointId: block.endpointId,
		endpointLabel: block.endpointLabel,
	};
	const previous = context.family.inclusion;
	const identity = {
		operationId: context.family.ref.operationId,
		expectedRevision: context.revision,
		hash: receipt.transactionHash,
	};
	const observation: ConfirmationObservation = previous
		? { ...identity, kind: "reorg", previous, current: evidence }
		: { ...identity, kind: "included", evidence };
	if (!(await context.emit(observation))) return;
	if (!context.current()) return;
	context.family.inclusion = evidence;
	context.family.needsInitialLookup = false;
}

export async function observeReorg(context: FamilyContext): Promise<void> {
	const previous = context.family.inclusion;
	if (!previous || !context.current()) return;
	const emitted = await context.emit({
		kind: "reorg",
		operationId: context.family.ref.operationId,
		expectedRevision: context.revision,
		hash: previous.receipt.transactionHash,
		previous,
	});
	if (emitted && context.current()) context.family.inclusion = undefined;
}

export async function observeFinal(context: FamilyContext, head: ChainHead): Promise<void> {
	const inclusion = context.family.inclusion;
	if (!inclusion || !context.current()) return;
	const emitted = await context.emit({
		kind: "final",
		operationId: context.family.ref.operationId,
		expectedRevision: context.revision,
		hash: inclusion.receipt.transactionHash,
		evidence: {
			...inclusion,
			canonicalBlockHash: inclusion.receipt.blockHash,
			observedHead: head,
			confirmations: head.number - inclusion.receipt.blockNumber + 1,
		},
	});
	if (emitted && context.current()) context.family.finished = true;
}

export async function observeExpiry(context: FamilyContext): Promise<void> {
	const family = context.family;
	if (!context.current() || family.finished || family.expired || context.now() < family.deadlineMs)
		return;
	const emitted = await context.emit({
		kind: "expired",
		operationId: family.ref.operationId,
		expectedRevision: context.revision,
		ref: family.ref,
	});
	if (emitted && context.current()) family.expired = true;
}
