import { InvalidTransactionError } from "../error-classes.js";
import type { AttemptInvocation, BroadcastEvidence, ExposureSummary } from "../rpc-types.js";

const increment = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);

export function recordInvocation(
	summaries: readonly ExposureSummary[],
	invocation: AttemptInvocation,
): readonly ExposureSummary[] {
	const previous = summaries.find((item) => item.hash === invocation.hash);
	if (
		summaries.some((item) => item.pendingInvocation) ||
		previous?.lastEvidence?.invocationId === invocation.invocationId
	)
		throw new InvalidTransactionError({ field: "invocation.sequence", reason: "mismatch" });
	const next: ExposureSummary = {
		hash: invocation.hash,
		invocationCount: increment(previous?.invocationCount ?? 0),
		broadcastInvocationCount: previous?.broadcastInvocationCount ?? 0,
		rejectionCount: previous?.rejectionCount ?? 0,
		uncertain: previous?.uncertain ?? false,
		accepted: previous?.accepted ?? false,
		lastEvidence: previous?.lastEvidence,
		pendingInvocation: invocation,
	};
	return [...summaries.filter((item) => item.hash !== invocation.hash), next];
}

export function recordEvidence(
	summaries: readonly ExposureSummary[],
	evidence: BroadcastEvidence,
): readonly ExposureSummary[] {
	const previous = summaries.find((item) => item.hash === evidence.hash);
	if (!previous) return summaries;
	if (previous.pendingInvocation?.invocationId !== evidence.invocationId)
		return summaries.map((item) =>
			item.hash !== evidence.hash
				? item
				: {
						...item,
						accepted: item.accepted || evidence.kind === "accepted",
						uncertain: item.uncertain || evidence.kind === "unknown",
					},
		);
	const next = {
		...previous,
		pendingInvocation: undefined,
		lastEvidence: evidence,
		rejectionCount:
			evidence.kind === "rejected" ? increment(previous.rejectionCount) : previous.rejectionCount,
		uncertain: previous.uncertain || evidence.kind === "unknown",
		accepted: previous.accepted || evidence.kind === "accepted",
	};
	return summaries.map((item) => (item.hash === evidence.hash ? next : item));
}

export function possiblyAccepted(summaries: readonly ExposureSummary[]): boolean {
	return summaries.some(
		(item) =>
			item.uncertain ||
			item.accepted ||
			item.pendingInvocation ||
			item.invocationCount !== item.rejectionCount,
	);
}
