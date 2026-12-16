import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";

export function assertAdmissionControl(
	clock: Clock,
	control: OperationControl,
	operationId: string,
): void {
	if (control.signal.aborted)
		throw new OperationCancelledError({ operationId, stage: "admission", reason: "caller" });
	if (control.deadlineMs <= clock.now())
		throw new DeadlineExceededError({
			operationId,
			stage: "admission",
			deadlineMs: control.deadlineMs,
		});
}

/** Attach one caller cancellation and one monotonic deadline to a queued request. */
export function armAdmissionWait(
	clock: Clock,
	control: OperationControl,
	onAbort: () => void,
	onDeadline: () => void,
): () => void {
	const timer = new AbortController();
	control.signal.addEventListener("abort", onAbort, { once: true });
	const remaining = control.deadlineMs - clock.now();
	if (control.signal.aborted) onAbort();
	else if (remaining <= 0) onDeadline();
	else void clock.sleep({ durationMs: remaining, signal: timer.signal }).then(onDeadline, () => {});
	return () => {
		control.signal.removeEventListener("abort", onAbort);
		timer.abort();
	};
}
