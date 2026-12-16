import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../error-classes.js";
import type {
	CancellationFactory,
	CancellationFactoryOptions,
	CancellationOptions,
	CancellationReason,
	CancellationScope,
	OperationControl,
} from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import { subscribeToAbort } from "./abort-subscriptions.js";
import { cancellationError } from "./cancellation-utils.js";

class DefaultCancellationScope implements CancellationScope {
	readonly control: OperationControl;
	private readonly controller = new AbortController();
	private readonly timer = new AbortController();
	private unsubscribeParent?: () => void;
	private disposed = false;

	constructor(options: CancellationOptions, clock: Clock) {
		this.control = { signal: this.controller.signal, deadlineMs: options.deadlineMs };
		const parent = options.parentSignal;
		if (parent?.aborted) {
			this.cancelFromParent(parent);
			return;
		}
		if (parent)
			this.unsubscribeParent = subscribeToAbort(parent, () => this.cancelFromParent(parent));
		const durationMs = options.deadlineMs - clock.now();
		if (durationMs <= 0) {
			this.cancel("deadline");
			return;
		}
		void clock.sleep({ durationMs, signal: this.timer.signal }).then(
			() => {
				if (!this.disposed) this.cancel("deadline");
			},
			() => {
				if (!this.disposed) this.cancel("caller");
			},
		);
	}

	cancel(reason: CancellationReason): void {
		const error =
			reason === "deadline"
				? new DeadlineExceededError({ stage: "control", deadlineMs: this.control.deadlineMs })
				: new OperationCancelledError({ stage: "preparation", reason });
		this.controller.abort(error);
		this.dispose();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribeParent?.();
		this.unsubscribeParent = undefined;
		this.timer.abort();
	}

	private cancelFromParent(parent: AbortSignal): void {
		this.controller.abort(cancellationError(parent, "preparation"));
		this.dispose();
	}
}

export class DefaultCancellationFactory implements CancellationFactory {
	private readonly clock: Clock;
	constructor(options: CancellationFactoryOptions) {
		this.clock = options.clock;
	}

	create(options: CancellationOptions): CancellationScope {
		if (!Number.isFinite(options.deadlineMs))
			throw new InvalidTransactionError({ field: "deadlineMs", reason: "invalid" });
		return new DefaultCancellationScope({ ...options }, this.clock);
	}
}
