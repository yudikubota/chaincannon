import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import { subscribeToAbort } from "./abort-subscriptions.js";
import type { JsonRpcClient } from "./json-rpc-transport.js";

export const MIN_READ_SHARE_MS = 2_000;

export type RpcStage = "preparation" | "broadcast";

export class RpcRequestScope {
	constructor(
		private readonly clock: Clock,
		private readonly isClosed: () => boolean,
	) {}

	assert(control: OperationControl, stage: RpcStage): void {
		if (!Number.isFinite(control.deadlineMs))
			throw new InvalidTransactionError({ field: "control.deadlineMs", reason: "invalid" });
		if (this.isClosed() || control.signal.aborted)
			throw new OperationCancelledError({ stage, reason: this.isClosed() ? "shutdown" : "caller" });
		if (this.clock.now() >= control.deadlineMs)
			throw new DeadlineExceededError({ stage, deadlineMs: control.deadlineMs });
	}

	async call(
		client: JsonRpcClient,
		method: string,
		params: unknown[],
		control: OperationControl,
		stage: RpcStage,
		onStart?: () => void,
	): Promise<unknown> {
		this.assert(control, stage);
		const request = new AbortController();
		const unsubscribe = subscribeToAbort(control.signal, () => request.abort());
		const timer = new AbortController();
		const remaining = control.deadlineMs - this.clock.now();
		void this.clock
			.sleep({ durationMs: remaining, signal: timer.signal })
			.then(() => request.abort())
			.catch(() => {});
		try {
			this.assert(control, stage);
			const value = await client.call(method, params, request.signal, onStart);
			this.assert(control, stage);
			return value;
		} finally {
			timer.abort();
			unsubscribe();
		}
	}

	/** Gives one attempt an equal share (at least MIN_READ_SHARE_MS) of the remaining deadline so a hung endpoint leaves budget for failover. */
	share(control: OperationControl, parts: number): OperationControl {
		const now = this.clock.now();
		const equal = Math.ceil(Math.max(0, control.deadlineMs - now) / Math.max(1, parts));
		const part = Math.max(MIN_READ_SHARE_MS, equal);
		return { signal: control.signal, deadlineMs: Math.min(control.deadlineMs, now + part) };
	}

	async wait(control: OperationControl, durationMs: number, stage: RpcStage): Promise<void> {
		this.assert(control, stage);
		const remaining = control.deadlineMs - this.clock.now();
		await this.clock.sleep({ durationMs: Math.min(durationMs, remaining), signal: control.signal });
		this.assert(control, stage);
	}
}
