import type { Clock, SleepInput } from "../../src/interfaces/clock.js";
import { FakeInvalidAdvanceError, FakeSleepAbortedError } from "./fake-errors.js";

interface Waiter {
	readonly wakeAtMs: number;
	readonly signal: AbortSignal;
	readonly resolve: () => void;
	readonly reject: (error: FakeSleepAbortedError) => void;
	readonly onAbort: () => void;
}

export class FakeClock implements Clock {
	private elapsedMs = 0;
	private readonly waiters = new Set<Waiter>();

	constructor(private readonly baseEpochMs = 1_700_000_000_000) {}

	now(): number {
		return this.elapsedMs;
	}

	epochMs(): number {
		return this.baseEpochMs + this.elapsedMs;
	}

	sleep(input: SleepInput): Promise<void> {
		if (input.signal.aborted) return Promise.reject(new FakeSleepAbortedError());
		if (input.durationMs <= 0) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				this.remove(waiter);
				reject(new FakeSleepAbortedError());
			};
			const waiter: Waiter = {
				wakeAtMs: this.elapsedMs + input.durationMs,
				signal: input.signal,
				resolve,
				reject,
				onAbort,
			};
			this.waiters.add(waiter);
			input.signal.addEventListener("abort", onAbort, { once: true });
			if (input.signal.aborted) onAbort();
		});
	}

	advance(durationMs: number): void {
		if (!Number.isFinite(durationMs) || durationMs < 0)
			throw new FakeInvalidAdvanceError(durationMs);
		this.elapsedMs += durationMs;
		for (const waiter of [...this.waiters]) {
			if (waiter.wakeAtMs > this.elapsedMs) continue;
			this.remove(waiter);
			waiter.resolve();
		}
	}

	pendingSleeps(): number {
		return this.waiters.size;
	}

	private remove(waiter: Waiter): void {
		this.waiters.delete(waiter);
		waiter.signal.removeEventListener("abort", waiter.onAbort);
	}
}
