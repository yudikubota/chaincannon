import {
	DEFAULT_RETRY_INITIAL_MS,
	DEFAULT_RETRY_MAX_MS,
	DEFAULT_RPC_TIMEOUT_MS,
} from "../defaults-constants.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import { isTransientReadFailure } from "./rpc-executor-read.js";

export interface TransientRetryInput {
	readonly control: OperationControl;
	readonly clock: Clock;
	readonly operationId: string;
}

type Settled<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: unknown };

/** Retries reads the executor marked transient, with backoff, until the operation deadline; then rethrows. */
export async function retryTransientRead<T>(
	work: () => Promise<T>,
	input: TransientRetryInput,
): Promise<T> {
	let delayMs = DEFAULT_RETRY_INITIAL_MS;
	for (;;) {
		const outcome = await settle(work());
		if (outcome.ok) return outcome.value;
		const remaining = input.control.deadlineMs - input.clock.now();
		if (!isTransientReadFailure(outcome.error) || remaining <= delayMs) throw outcome.error;
		await backoff(delayMs, input);
		delayMs = Math.min(delayMs * 2, DEFAULT_RETRY_MAX_MS);
	}
}

function settle<T>(work: Promise<T>): Promise<Settled<T>> {
	return work.then(
		(value): Settled<T> => ({ ok: true, value }),
		(error: unknown): Settled<T> => ({ ok: false, error }),
	);
}

async function backoff(delayMs: number, input: TransientRetryInput): Promise<void> {
	try {
		await input.clock.sleep({ durationMs: delayMs, signal: input.control.signal });
	} catch {
		throw new OperationCancelledError({
			operationId: input.operationId,
			stage: "preparation",
			reason: "caller",
		});
	}
}

/** Underlying shared work has its own finite deadline, independent of callers. */
export async function runSharedRead<T>(
	clock: Clock,
	load: (control: OperationControl) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const control = { signal: controller.signal, deadlineMs: clock.now() + DEFAULT_RPC_TIMEOUT_MS };
	try {
		return await waitForShared(load(control), control, clock);
	} finally {
		controller.abort();
	}
}

export async function waitForShared<T>(
	work: Promise<T>,
	control: OperationControl,
	clock: Clock,
	operationId?: string,
): Promise<T> {
	if (control.signal.aborted)
		throw new OperationCancelledError({ operationId, stage: "preparation", reason: "caller" });
	if (!Number.isFinite(control.deadlineMs))
		throw new InvalidTransactionError({ field: "control.deadlineMs", reason: "invalid" });
	const remaining = control.deadlineMs - clock.now();
	if (remaining <= 0)
		throw new DeadlineExceededError({
			operationId,
			stage: "preparation",
			deadlineMs: control.deadlineMs,
		});
	const timer = new AbortController();
	let onAbort: () => void = () => undefined;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () =>
			reject(new OperationCancelledError({ operationId, stage: "preparation", reason: "caller" }));
		control.signal.addEventListener("abort", onAbort, { once: true });
		if (control.signal.aborted) onAbort();
	});
	const expired = clock.sleep({ durationMs: remaining, signal: timer.signal }).then(() => {
		throw new DeadlineExceededError({
			operationId,
			stage: "preparation",
			deadlineMs: control.deadlineMs,
		});
	});
	try {
		return await Promise.race([work, aborted, expired]);
	} finally {
		timer.abort();
		control.signal.removeEventListener("abort", onAbort);
	}
}
