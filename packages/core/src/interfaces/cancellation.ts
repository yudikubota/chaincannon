import type { Clock } from "./clock.js";

/** Absolute deadlines use the injected monotonic clock, never epoch time; docs/design/reliability.md §§6–7. */
export interface OperationControl {
	readonly signal: AbortSignal;
	readonly deadlineMs: number;
}

export type CancellationReason = "caller" | "shutdown" | "deadline";

export interface CancellationScope {
	readonly control: OperationControl;
	cancel(reason: CancellationReason): void;
	/** Idempotently remove parent listeners and deadline timers. */
	dispose(): void;
}

export interface CancellationOptions {
	readonly parentSignal?: AbortSignal;
	readonly deadlineMs: number;
}

export interface CancellationFactory {
	create(options: CancellationOptions): CancellationScope;
}

export interface CancellationFactoryOptions {
	readonly clock: Clock;
}
