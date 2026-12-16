import {
	OperationCancelledError,
	ReliabilityError,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "../error-classes.js";
import type { FailureCategory, SubmissionFailure, UnknownReason } from "../lifecycle-types.js";
import { safeCause } from "./async-control.js";
import { possiblyAccepted } from "./broadcast.js";
import { logEntry } from "./observers.js";
import type { Operation, Runtime } from "./operation.js";
import { exposed, reference, terminal, walletPause } from "./operation.js";
import { finish } from "./settle-chain.js";

export function classifyFailure(
	error: unknown,
	fallback: FailureCategory = "unknown",
): FailureCategory {
	if (!(error instanceof ReliabilityError)) return fallback;
	return error.category === "reverted" ? "unknown" : error.category;
}

function retainOriginal(op: Operation, error: unknown): void {
	if (op.originalFailure !== undefined || error === undefined) return;
	op.originalFailure =
		error instanceof SubmissionFailedError && error.cause !== undefined ? error.cause : error;
}

/** Failed local cleanup cannot authorize a new nonce or a background broadcast. */
export function failCleanup(op: Operation, error: unknown): void {
	const runtime = op.runtime;
	retainOriginal(op, error);
	runtime.observers.report(error, "submission-cleanup");
	if (runtime.closed || op.submitted.settled) return;
	const record = op.record();
	if (possiblyAccepted(record.exposures)) {
		uncertain(runtime, op, "broadcast-budget");
		return;
	}
	op.cleanupOnly = true;
	op.nextRepairAtMs = runtime.clock.now() + runtime.config.replacement.repairIntervalMs;
	runtime.admission.pause(walletPause(op, "nonce-gap"));
	op.lease.releaseActive();
	op.cleanupFailure = {
		operationId: op.id,
		outcome: "not-submitted",
		stage: op.lastStage,
		category: classifyFailure(error),
		message: "Unbroadcast nonce cleanup failed",
		cause: safeCause(error),
	};
	op.submitted.reject(new SubmissionFailedError(op.cleanupFailure, op.originalFailure));
}

/** The caller serializes this transition; exposure always takes precedence over error category. */
export async function failOperation(
	runtime: Runtime,
	op: Operation,
	error: unknown,
	fallback: FailureCategory = "unknown",
): Promise<void> {
	const record = runtime.store.get({ operationId: op.id });
	if (runtime.closed || !record || terminal(record)) return;
	retainOriginal(op, error);
	if (possiblyAccepted(record.exposures)) {
		await quarantine(runtime, op, unknownReason(error), error);
		return;
	}
	if (op.reservationPending) {
		retainPendingReservation(runtime, op, error, fallback);
		return;
	}
	op.cleanupOnly = true;
	await op.releaseNonce(
		exposed(record) ? "definitively-rejected" : "preparation-failed",
		record.reservation ?? op.reservation,
	);
	if (runtime.closed) return;
	const failure: SubmissionFailure = op.cleanupFailure ?? {
		operationId: op.id,
		outcome: "not-submitted",
		stage: op.lastStage,
		category: classifyFailure(error, fallback),
		message: "Submission failed before acceptance",
		cause: safeCause(error),
		ref: record.reservation ? reference(record) : undefined,
	};
	const failed = op.patch({
		state: { phase: exposed(record) ? "rejected" : "failed-before-broadcast", failure },
	});
	finish(runtime, op);
	const typed = new SubmissionFailedError(failure, op.originalFailure);
	op.submitted.reject(typed);
	const entry = logEntry(failed, runtime.timeAnchor);
	const notification = new SubmissionFailedError(failure);
	runtime.observers.publish("submissionFailed", { entry, failure: notification }, () =>
		runtime.hooks.onTxFailed(entry, notification),
	);
}

function retainPendingReservation(
	runtime: Runtime,
	op: Operation,
	error: unknown,
	fallback: FailureCategory,
): void {
	if (op.cleanupOnly) return;
	retainOriginal(op, error);
	op.cleanupOnly = true;
	op.nextRepairAtMs = runtime.clock.now() + runtime.config.replacement.repairIntervalMs;
	runtime.admission.pause(walletPause(op, "nonce-gap"));
	op.lease.releaseActive();
	op.releaseGate();
	op.cleanupFailure = {
		operationId: op.id,
		outcome: "not-submitted",
		stage: op.lastStage,
		category: classifyFailure(error, fallback),
		message: "Reservation outcome pending after submission stopped",
		cause: safeCause(error),
	};
	op.submitted.reject(new SubmissionFailedError(op.cleanupFailure, op.originalFailure));
}

function unknownReason(error: unknown): UnknownReason {
	if (error instanceof SubmissionUnknownError) return error.reason;
	if (!(error instanceof OperationCancelledError)) return "broadcast-budget";
	return error.details.reason === "shutdown" ? "shutdown" : "cancelled";
}

export async function quarantine(
	runtime: Runtime,
	op: Operation,
	reason: UnknownReason,
	error?: unknown,
): Promise<void> {
	if (runtime.closed) return;
	const record = op.record();
	if (terminal(record)) return;
	const failure = {
		outcome: "unknown" as const,
		ref: reference(record),
		reason,
		cause: error === undefined ? undefined : safeCause(error),
	};
	const typed = new SubmissionUnknownError(failure);
	const wasExpired = record.expired;
	op.nextRepairAtMs = runtime.clock.now() + runtime.config.replacement.repairIntervalMs;
	const dropped = op.patch({ expired: true, state: { phase: "dropped", failure } });
	runtime.admission.pause(walletPause(op, "quarantine"));
	op.lease.releaseActive();
	op.releaseGate();
	op.submitted.reject(typed);
	if (record.reservation)
		await runtime.ledger.quarantine({ reservation: record.reservation, reason });
	if (runtime.closed || wasExpired) return;
	if (reason !== "tracking-deadline" && reason !== "shutdown") uncertain(runtime, op, reason);
	const entry = logEntry(dropped, runtime.timeAnchor);
	runtime.observers.publish("dropped", { entry, failure: typed }, () =>
		runtime.hooks.onTxDropped(entry, typed),
	);
}

export function uncertain(runtime: Runtime, op: Operation, reason: UnknownReason): void {
	if (runtime.closed) return;
	const record = op.record();
	const failure = new SubmissionUnknownError({
		outcome: "unknown",
		ref: reference(record),
		reason,
	});
	op.submitted.reject(failure);
	op.releaseGate();
	const entry = logEntry(record, runtime.timeAnchor);
	runtime.observers.publish("uncertain", { entry, failure }, () =>
		runtime.hooks.onTxUncertain(entry, failure),
	);
}
