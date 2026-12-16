import type { CancelledOperation } from "../error-classes.js";
import {
	DeadlineExceededError,
	OperationCancelledError,
	type ReliabilityError,
} from "../error-classes.js";

export function cancellationError(
	signal: AbortSignal,
	stage: CancelledOperation["stage"],
): ReliabilityError {
	if (signal.reason instanceof DeadlineExceededError) return signal.reason;
	if (signal.reason instanceof OperationCancelledError) return signal.reason;
	return new OperationCancelledError({ stage, reason: "caller" });
}

export interface CancellableTask<T> {
	readonly task: Promise<T>;
	readonly signal: AbortSignal;
	readonly stage: CancelledOperation["stage"];
}

/** Observe the underlying task even when its implementation ignores cancellation. */
export function raceCancellation<T>(input: CancellableTask<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const cleanup = () => input.signal.removeEventListener("abort", onAbort);
		const onAbort = () => {
			cleanup();
			reject(cancellationError(input.signal, input.stage));
		};
		input.signal.addEventListener("abort", onAbort, { once: true });
		input.task.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error: unknown) => {
				cleanup();
				reject(error);
			},
		);
		if (input.signal.aborted) onAbort();
	});
}
