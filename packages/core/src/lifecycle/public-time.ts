import { InvalidTransactionError } from "../error-classes.js";
import type { Clock } from "../interfaces/clock.js";
import type {
	InternalFeeQuote,
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	InternalSignedAttempt,
} from "../lifecycle-types.js";
import type {
	FeeQuote,
	FinalityEvidence,
	InclusionEvidence,
	OperationTiming,
	RecoveryRecord,
	SignedAttempt,
} from "../public-lifecycle-types.js";
import type { OperationRecord } from "../transaction-store-types.js";
import { reference } from "./operation.js";

/** A monotonic/epoch pair read from one clock; converts only that clock's readings. */
export interface TimeAnchor {
	readonly monotonicMs: number;
	readonly epochMs: number;
}
export function clockTimeAnchor(clock: Clock): TimeAnchor {
	return { monotonicMs: clock.now(), epochMs: clock.epochMs() };
}
export function epochTime(anchor: TimeAnchor, monotonicMs: number): number {
	return anchor.epochMs + monotonicMs - anchor.monotonicMs;
}
/** Operation timestamps are recorded as epoch values when written; no conversion. */
export function publicTiming(record: OperationRecord): OperationTiming {
	const { timing } = record;
	return Object.freeze({
		createdAtEpochMs: timing.createdAtEpochMs,
		firstBroadcastAtEpochMs: timing.firstBroadcastAtEpochMs,
		acceptedAtEpochMs: timing.acceptedAtEpochMs,
		includedAtEpochMs: timing.includedAtEpochMs,
		finalizedAtEpochMs: timing.finalizedAtEpochMs,
	});
}
export function publicAttempt(input: {
	attempt: InternalSignedAttempt;
	anchor: TimeAnchor;
}): SignedAttempt {
	const { createdAtMs, ...attempt } = input.attempt;
	return Object.freeze({ ...attempt, createdAtEpochMs: epochTime(input.anchor, createdAtMs) });
}
export function publicInclusion(input: {
	evidence: InternalInclusionEvidence;
	anchor: TimeAnchor;
}): InclusionEvidence {
	const { observedAtMs, ...evidence } = input.evidence;
	return Object.freeze({ ...evidence, observedAtEpochMs: epochTime(input.anchor, observedAtMs) });
}
export function publicFinality(input: {
	evidence: InternalFinalityEvidence;
	anchor: TimeAnchor;
}): FinalityEvidence {
	const { observedAtMs, ...evidence } = input.evidence;
	return Object.freeze({
		...evidence,
		observedHead: Object.freeze({ ...evidence.observedHead }),
		observedAtEpochMs: epochTime(input.anchor, observedAtMs),
	});
}
export function publicQuote(input: { quote: InternalFeeQuote; anchor: TimeAnchor }): FeeQuote {
	const { quotedAtMs, expiresAtMs, ...quote } = input.quote;
	return Object.freeze({
		...quote,
		fees: Object.freeze({ ...quote.fees }),
		quotedAtEpochMs: epochTime(input.anchor, quotedAtMs),
		expiresAtEpochMs: epochTime(input.anchor, expiresAtMs),
	});
}
export function publicRecovery(record: OperationRecord, anchor: TimeAnchor): RecoveryRecord {
	const attempt = record.attempts.at(-1);
	const phase = record.state.phase;
	if (!attempt || !["signed", "broadcast", "included", "dropped"].includes(phase))
		throw new InvalidTransactionError({ field: "recovery", reason: "invalid" });
	const state = phase as RecoveryRecord["state"];
	return Object.freeze({
		ref: reference(record),
		intent: attempt.transaction,
		state,
		attempts: Object.freeze(
			record.attempts.map((item) => publicAttempt({ attempt: item, anchor })),
		),
	});
}
