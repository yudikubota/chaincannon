import type { Hash } from "viem";
import type { AttemptInvocation, BroadcastEvidence, ExposureSummary } from "../rpc-types.js";

// Another transaction already holds this nonce, so it is not free to reuse; docs/design/reliability.md §3 response rules.
const NONCE_OCCUPIED_CODES = new Set(["nonce-too-low", "replacement-underpriced"]);

export function saturatingIncrement(count: number): number {
	return Math.min(count + 1, Number.MAX_SAFE_INTEGER);
}

function emptyExposure(hash: Hash): ExposureSummary {
	return { hash, invocationCount: 0, rejectionCount: 0, uncertain: false, accepted: false };
}

/** Idempotent per invocation ID; an unfinished earlier invocation becomes uncertain. */
export function recordInvocation(
	current: ExposureSummary | undefined,
	invocation: AttemptInvocation,
): ExposureSummary {
	if (current?.pendingInvocation?.invocationId === invocation.invocationId) return current;
	if (current?.lastEvidence?.invocationId === invocation.invocationId) return current;
	const base = current ?? emptyExposure(invocation.hash);
	return {
		...base,
		invocationCount: saturatingIncrement(base.invocationCount),
		uncertain: base.uncertain || base.pendingInvocation !== undefined,
		pendingInvocation: invocation,
	};
}

/** Acceptance and uncertainty are sticky; a later rejection never clears them. docs/design/reliability.md §0 A3. */
export function recordEvidence(
	current: ExposureSummary | undefined,
	evidence: BroadcastEvidence,
): ExposureSummary {
	if (current?.lastEvidence?.invocationId === evidence.invocationId) return current;
	const base = current ?? emptyExposure(evidence.hash);
	const matched = base.pendingInvocation?.invocationId === evidence.invocationId;
	const rejected = evidence.kind === "rejected";
	return {
		hash: base.hash,
		invocationCount: matched ? base.invocationCount : saturatingIncrement(base.invocationCount),
		rejectionCount: rejected ? saturatingIncrement(base.rejectionCount) : base.rejectionCount,
		accepted: base.accepted || evidence.kind === "accepted",
		uncertain: base.uncertain || evidence.kind === "unknown" || occupiesNonce(evidence),
		pendingInvocation: matched ? undefined : base.pendingInvocation,
		lastEvidence: evidence,
	};
}

/** Release needs no pending invocation, no uncertainty/acceptance, and a rejection per invocation. */
export function isReleasable(exposures: Iterable<ExposureSummary>): boolean {
	for (const exposure of exposures) {
		if (exposure.uncertain || exposure.accepted) return false;
		if (exposure.pendingInvocation) return false;
		if (exposure.rejectionCount < exposure.invocationCount) return false;
	}
	return true;
}

/** Possibly in a mempool or block and not currently being broadcast. */
export function needsRebroadcast(exposures: Iterable<ExposureSummary>): boolean {
	let live = false;
	for (const exposure of exposures) {
		if (exposure.pendingInvocation) return false;
		live = live || exposure.accepted || exposure.uncertain;
	}
	return live;
}

function occupiesNonce(evidence: BroadcastEvidence): boolean {
	return evidence.kind === "rejected" && NONCE_OCCUPIED_CODES.has(evidence.rejection.code);
}
