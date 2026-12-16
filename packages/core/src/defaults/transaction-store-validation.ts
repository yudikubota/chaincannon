import { isDeepStrictEqual } from "node:util";
import { InvalidTransactionError } from "../error-classes.js";
import type { OperationPhase, PreparedTransaction, SubmissionRef } from "../lifecycle-types.js";
import type { ExposureSummary } from "../rpc-types.js";
import type { OperationRecord, TransitionOperation } from "../transaction-store-types.js";

type NextRecord = TransitionOperation["next"];

const ALLOWED: Record<OperationPhase, readonly OperationPhase[]> = {
	preparing: ["prepared", "failed-before-broadcast"],
	prepared: ["prepared", "reserved", "failed-before-broadcast"],
	reserved: ["prepared", "signed", "failed-before-broadcast"],
	signed: ["broadcast", "included", "failed-before-broadcast"],
	broadcast: ["broadcast", "included", "dropped", "rejected"],
	included: ["included", "broadcast", "final", "dropped"],
	dropped: ["dropped", "broadcast", "included", "final"],
	final: [],
	rejected: [],
	"failed-before-broadcast": [],
};

function invalid(field: string): never {
	throw new InvalidTransactionError({ field, reason: "mismatch" });
}

function sameExecution(a: PreparedTransaction, b: PreparedTransaction): boolean {
	return (
		a.chainId === b.chainId &&
		a.address.toLowerCase() === b.address.toLowerCase() &&
		a.nonce === b.nonce &&
		a.to.toLowerCase() === b.to.toLowerCase() &&
		a.data.toLowerCase() === b.data.toLowerCase() &&
		a.value === b.value &&
		a.gas === b.gas &&
		a.fees.type === b.fees.type
	);
}

function validateAttempts(previous: OperationRecord, next: NextRecord): void {
	if (
		next.attempts.length < previous.attempts.length ||
		next.attempts.length > previous.attempts.length + 1
	)
		invalid("attempts");
	for (let index = 0; index < previous.attempts.length; index++) {
		if (!isDeepStrictEqual(previous.attempts[index], next.attempts[index])) invalid("attempts");
	}
	if (next.replacementsCreated !== Math.max(0, next.attempts.length - 1))
		invalid("replacementsCreated");
	const first = next.attempts[0];
	if (!first) return;
	if (!next.reservation || first.transaction.nonce !== next.reservation.nonce)
		invalid("reservation");
	if (
		first.transaction.chainId !== next.reservation.chainId ||
		first.transaction.address.toLowerCase() !== next.reservation.address.toLowerCase()
	)
		invalid("attempts.wallet");
	for (const attempt of next.attempts) {
		if (!sameExecution(first.transaction, attempt.transaction)) invalid("attempts.execution");
		if (attempt.transaction.nonce !== next.reservation.nonce) invalid("attempts.nonce");
		if (attempt.attemptIndex !== next.attempts.indexOf(attempt)) invalid("attempts.index");
	}
}

function stateRef(next: NextRecord): SubmissionRef | undefined {
	const state = next.state;
	if (
		state.phase === "signed" ||
		state.phase === "broadcast" ||
		state.phase === "included" ||
		state.phase === "final"
	)
		return state.ref;
	if (state.phase === "dropped") return state.failure.ref;
	return undefined;
}

function validateReference(next: NextRecord): void {
	const ref = stateRef(next);
	if (!ref) return;
	if (!next.reservation || next.attempts.length === 0) invalid("state.ref");
	if (
		ref.operationId !== next.reservation.operationId ||
		ref.chainId !== next.reservation.chainId ||
		ref.wallet.toLowerCase() !== next.reservation.address.toLowerCase() ||
		ref.nonce !== next.reservation.nonce
	)
		invalid("state.ref.identity");
	if (ref.hashes.length !== next.attempts.length) invalid("state.ref.hashes");
	for (let index = 0; index < ref.hashes.length; index++) {
		if (ref.hashes[index]?.toLowerCase() !== next.attempts[index]?.hash.toLowerCase())
			invalid("state.ref.hashes");
	}
	const state = next.state;
	if (
		state.phase === "final" &&
		!ref.hashes.some(
			(hash) => hash.toLowerCase() === state.finality.receipt.transactionHash.toLowerCase(),
		)
	)
		invalid("state.finality");
}

function validateExposures(
	previous: readonly ExposureSummary[],
	next: readonly ExposureSummary[],
	hashes: ReadonlySet<string>,
): void {
	if (next.length > hashes.size) invalid("exposures");
	const seen = new Set<string>();
	const byHash = new Map(next.map((item) => [item.hash.toLowerCase(), item]));
	for (const item of next) {
		const hash = item.hash.toLowerCase();
		const broadcastCount = item.broadcastInvocationCount ?? 0;
		if (!hashes.has(hash) || seen.has(hash)) invalid("exposures.hash");
		if (
			!Number.isSafeInteger(item.invocationCount) ||
			item.invocationCount < 0 ||
			!Number.isSafeInteger(item.rejectionCount) ||
			item.rejectionCount < 0 ||
			item.rejectionCount > item.invocationCount ||
			!Number.isSafeInteger(broadcastCount) ||
			broadcastCount < 0 ||
			broadcastCount > item.invocationCount
		)
			invalid("exposures.count");
		seen.add(hash);
	}
	for (const old of previous) {
		const current = byHash.get(old.hash.toLowerCase());
		if (!current) invalid("exposures.removed");
		if (
			current.invocationCount < old.invocationCount ||
			current.rejectionCount < old.rejectionCount ||
			(current.broadcastInvocationCount ?? 0) < (old.broadcastInvocationCount ?? 0)
		)
			invalid("exposures.count");
		if ((old.uncertain && !current.uncertain) || (old.accepted && !current.accepted))
			invalid("exposures.evidence");
	}
}

export function validateStoreTransition(previous: OperationRecord, next: NextRecord): void {
	if (!ALLOWED[previous.state.phase].includes(next.state.phase)) invalid("state.phase");
	if (
		next.reservation &&
		(next.reservation.operationId !== previous.operationId ||
			next.reservation.chainId !== previous.wallet.chainId ||
			next.reservation.address.toLowerCase() !== previous.wallet.address.toLowerCase())
	)
		invalid("reservation.identity");
	if (
		next.intent &&
		(next.intent.chainId !== previous.wallet.chainId ||
			next.intent.address.toLowerCase() !== previous.wallet.address.toLowerCase())
	)
		invalid("intent.wallet");
	if (previous.submitted && !next.submitted) invalid("submitted");
	if (previous.expired && !next.expired) invalid("expired");
	if (
		previous.firstBroadcastAtMs !== undefined &&
		next.firstBroadcastAtMs !== previous.firstBroadcastAtMs
	)
		invalid("firstBroadcastAtMs");
	if (
		previous.trackingDeadlineMs !== undefined &&
		next.trackingDeadlineMs !== previous.trackingDeadlineMs
	)
		invalid("trackingDeadlineMs");
	if (next.timing.createdAtEpochMs !== previous.timing.createdAtEpochMs)
		invalid("timing.createdAtEpochMs");
	if (
		previous.timing.firstBroadcastAtEpochMs !== undefined &&
		next.timing.firstBroadcastAtEpochMs !== previous.timing.firstBroadcastAtEpochMs
	)
		invalid("timing.firstBroadcastAtEpochMs");
	if (previous.attempts.length > 0 && !isDeepStrictEqual(previous.intent, next.intent))
		invalid("intent");
	if (
		previous.reservation &&
		previous.attempts.length > 0 &&
		!isDeepStrictEqual(previous.reservation, next.reservation)
	)
		invalid("reservation");
	if (
		previous.reservation &&
		next.state.phase !== "prepared" &&
		next.state.phase !== "failed-before-broadcast" &&
		!isDeepStrictEqual(previous.reservation, next.reservation)
	)
		invalid("reservation");
	if (previous.state.phase === "reserved" && next.state.phase === "prepared" && next.reservation)
		invalid("reservation");
	validateAttempts(previous, next);
	validateReference(next);
	const hashes = new Set(next.attempts.map((attempt) => attempt.hash.toLowerCase()));
	if (hashes.size !== next.attempts.length) invalid("attempts.hash");
	validateExposures(previous.exposures, next.exposures, hashes);
}
