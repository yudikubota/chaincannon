import type { CancelledOperation } from "../error-classes.js";
import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { SanitizedCause } from "../lifecycle-types.js";
import { failureCode } from "./failure-code.js";

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
	settled: boolean;
}
export function deferred<T>(): Deferred<T> {
	let resolvePromise: (value: T) => void = () => {};
	let rejectPromise: (error: unknown) => void = () => {};
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	const result: Deferred<T> = {
		promise,
		settled: false,
		resolve(value) {
			if (result.settled) return;
			result.settled = true;
			resolvePromise(value);
		},
		reject(error) {
			if (result.settled) return;
			result.settled = true;
			rejectPromise(error);
		},
	};
	void promise.catch(() => {});
	return result;
}
export function checkControl(
	clock: Clock,
	control: OperationControl,
	stage: CancelledOperation["stage"] = "preparation",
): void {
	if (control.signal.aborted) throw abortError(control, stage);
	if (clock.now() >= control.deadlineMs)
		throw new DeadlineExceededError({ stage, deadlineMs: control.deadlineMs });
}
export function abortError(
	control: OperationControl,
	stage: CancelledOperation["stage"],
): DeadlineExceededError | OperationCancelledError {
	const reason: unknown = control.signal.reason;
	if (reason instanceof DeadlineExceededError)
		return new DeadlineExceededError({ ...reason.details, stage });
	return new OperationCancelledError({
		operationId: reason instanceof OperationCancelledError ? reason.details.operationId : undefined,
		stage,
		reason: reason instanceof OperationCancelledError ? reason.details.reason : "caller",
	});
}
export function guarded<T>(
	work: Promise<T>,
	control: OperationControl,
	stage: CancelledOperation["stage"] = "preparation",
): Promise<T> {
	if (control.signal.aborted) {
		void work.catch(() => {});
		return Promise.reject(abortError(control, stage));
	}
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			cleanup();
			reject(abortError(control, stage));
		};
		const cleanup = () => control.signal.removeEventListener("abort", abort);
		control.signal.addEventListener("abort", abort, { once: true });
		work.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
		if (control.signal.aborted) abort();
	});
}
/** Untrusted exception messages can contain RPC credentials; diagnostics use static text. docs/design/reliability.md §7. */
export function safeCause(error: unknown): SanitizedCause {
	return {
		name: "ComponentFailure",
		message:
			error instanceof DeadlineExceededError ? "Deadline exceeded" : "Component operation failed",
		...codeOf(error),
	};
}

function codeOf(error: unknown): { code?: string } {
	const code = failureCode(error);
	return code === undefined ? {} : { code };
}

export async function acquire<T>(input: {
	work: Promise<T>;
	control: OperationControl;
	stage?: CancelledOperation["stage"];
	release: (value: T) => void | Promise<void>;
	report: (error: unknown) => void;
}): Promise<T> {
	let completed = false;
	let abandoned = false;
	let released = false;
	let value: { item: T } | undefined;
	const release = (item: T) => {
		if (released) return;
		released = true;
		void Promise.resolve()
			.then(() => input.release(item))
			.catch(input.report)
			.catch(() => {
				/* Diagnostics cannot turn an observed cleanup failure into an unhandled rejection. */
			});
	};
	const work = input.work.then((item) => {
		completed = true;
		value = { item };
		if (abandoned) release(item);
		return item;
	});
	try {
		return await guarded(work, input.control, input.stage);
	} catch (error) {
		abandoned = true;
		if (completed && value) release(value.item);
		throw error;
	}
}
