import { performance } from "node:perf_hooks";
import { InvalidTransactionError } from "../error-classes.js";
import type { Clock, SleepInput } from "../interfaces/clock.js";
import { cancellationError } from "./cancellation-utils.js";

const MAX_TIMER_MS = 2_147_483_647;

export class SystemClock implements Clock {
	now(): number {
		return performance.now();
	}
	epochMs(): number {
		return Date.now();
	}

	sleep(input: SleepInput): Promise<void> {
		if (input.signal.aborted) return Promise.reject(cancellationError(input.signal, "preparation"));
		if (!Number.isFinite(input.durationMs) || input.durationMs < 0)
			return Promise.reject(
				new InvalidTransactionError({ field: "durationMs", reason: "invalid" }),
			);
		if (input.durationMs === 0) return Promise.resolve();
		return this.sleepUntil(this.now() + input.durationMs, input.signal);
	}

	private sleepUntil(deadlineMs: number, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout>;
			const cleanup = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				cleanup();
				reject(cancellationError(signal, "preparation"));
			};
			const tick = () => {
				const remainingMs = deadlineMs - this.now();
				if (remainingMs > 0) {
					timer = setTimeout(tick, Math.min(remainingMs, MAX_TIMER_MS));
					return;
				}
				cleanup();
				resolve();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) {
				onAbort();
				return;
			}
			tick();
		});
	}
}
