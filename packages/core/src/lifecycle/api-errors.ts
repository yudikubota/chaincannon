import {
	DuplicateOperationError,
	ReliabilityError,
	SubmissionFailedError,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "../error-classes.js";
import type { FailureCategory, SubmissionRef } from "../lifecycle-types.js";
import { safeCause } from "./async-control.js";

export function normalizeSendFailure(error: unknown, operationId: string): never {
	if (
		error instanceof DuplicateOperationError ||
		error instanceof SubmissionFailedError ||
		error instanceof SubmissionUnknownError ||
		error instanceof TransactionRevertedError
	)
		throw error;
	const category: FailureCategory =
		error instanceof ReliabilityError && error.category !== "reverted" ? error.category : "unknown";
	throw new SubmissionFailedError(
		{
			operationId,
			outcome: "not-submitted",
			stage: "admission",
			category,
			message: "Submission failed before exposure",
			cause: safeCause(error),
		},
		error,
	);
}

export function normalizeWaitFailure(error: unknown, ref: SubmissionRef): never {
	if (error instanceof SubmissionUnknownError || error instanceof TransactionRevertedError)
		throw error;
	throw new SubmissionUnknownError({
		outcome: "unknown",
		ref,
		reason: "tracking-error",
		cause: safeCause(error),
	});
}
