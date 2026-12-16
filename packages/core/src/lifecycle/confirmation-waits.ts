import { randomUUID } from "node:crypto";
import type { AdvancedFinalReceiptEvent as FinalReceiptEvent } from "../advanced-lifecycle-events.js";
import {
	InvalidTransactionError,
	SubmissionFailedError,
	SubmissionUnknownError,
	TrackedCapacityError,
	TransactionRevertedError,
} from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { ConfirmationObservation } from "../interfaces/confirmation-tracker.js";
import type { WaitOptions } from "../interfaces/lifecycle-api.js";
import type { InternalInclusionEvidence, SubmissionRef } from "../lifecycle-types.js";
import type { OperationRecord } from "../transaction-store-types.js";
import type { Deferred } from "./async-control.js";
import { deferred, guarded } from "./async-control.js";
import { finalEvent } from "./observers.js";
import type { Runtime } from "./operation.js";
import { reference } from "./operation.js";
import { clockTimeAnchor, publicFinality, type TimeAnchor } from "./public-time.js";

interface Lookup {
	anchor: TimeAnchor;
	key: string;
	id: string;
	ref: SubmissionRef;
	revision: number;
	deadlineMs: number;
	result: Deferred<FinalReceiptEvent>;
	users: number;
	inclusion?: InternalInclusionEvidence;
}
export class ConfirmationWaits {
	private readonly lookups = new Map<string, Lookup>();
	private readonly keys = new Map<string, string>();
	constructor(private readonly runtime: Runtime) {}
	async wait(ref: SubmissionRef, options: WaitOptions = {}): Promise<FinalReceiptEvent> {
		const runtime = this.runtime;
		if (
			ref.chainId !== runtime.config.chainId ||
			!Number.isSafeInteger(ref.nonce) ||
			ref.nonce < 0 ||
			ref.hashes.length === 0
		)
			throw new InvalidTransactionError({ field: "ref", reason: "invalid" });
		ref = Object.freeze({ ...ref, hashes: Object.freeze([...ref.hashes]) });
		const timeout = options.timeoutMs ?? runtime.config.waitTimeoutMs;
		if (!Number.isFinite(timeout) || timeout <= 0)
			throw new InvalidTransactionError({ field: "timeoutMs", reason: "invalid" });
		const scope = runtime.cancellation.create({
			deadlineMs: runtime.clock.now() + timeout,
			parentSignal: options.signal
				? AbortSignal.any([options.signal, runtime.root.signal])
				: runtime.root.signal,
		});
		try {
			const record = runtime.store.get({ operationId: ref.operationId });
			if (!record) return await this.lookup(ref, scope.control);
			assertSameOperation(reference(record), ref);
			return await this.waitRetained(record, scope.control);
		} catch (error) {
			if (scope.control.signal.aborted)
				throw new SubmissionUnknownError({
					outcome: "unknown",
					ref,
					reason: runtime.sealed
						? "shutdown"
						: options.signal?.aborted
							? "cancelled"
							: "wait-timeout",
				});
			throw error;
		} finally {
			scope.dispose();
		}
	}
	private async waitRetained(
		current: OperationRecord,
		control: OperationControl,
	): Promise<FinalReceiptEvent> {
		while (true) {
			if (current.state.phase === "final")
				return resultOrRevert(finalEvent(current, this.runtime.timeAnchor));
			if (current.state.phase === "rejected" || current.state.phase === "failed-before-broadcast")
				throw new SubmissionFailedError(current.state.failure);
			current = await guarded(
				this.runtime.store.waitForChange({
					operationId: current.operationId,
					afterRevision: current.revision,
					signal: control.signal,
				}),
				control,
				"tracking",
			);
		}
	}
	handles(id: string): boolean {
		return this.lookups.has(id);
	}
	async observe(observation: ConfirmationObservation): Promise<void> {
		const lookup = this.lookups.get(observation.operationId);
		if (!lookup || lookup.result.settled || this.runtime.sealed) return;
		if (observation.expectedRevision !== lookup.revision) {
			this.track(lookup);
			return;
		}
		if (observation.kind === "expired") {
			lookup.result.reject(
				new SubmissionUnknownError({
					outcome: "unknown",
					ref: lookup.ref,
					reason: "tracking-deadline",
				}),
			);
			return;
		}
		if (!lookup.ref.hashes.includes(observation.hash)) return;
		if (observation.kind === "final") {
			lookup.result.resolve({
				operationId: lookup.ref.operationId,
				revision: null,
				ref: lookup.ref,
				hash: observation.hash,
				late: false,
				finality: publicFinality({ evidence: observation.evidence, anchor: lookup.anchor }),
				latency: null,
			});
			return;
		}
		lookup.inclusion = observation.kind === "included" ? observation.evidence : observation.current;
		lookup.revision++;
		this.track(lookup);
	}
	close(): void {
		for (const lookup of this.lookups.values())
			lookup.result.reject(
				new SubmissionUnknownError({ outcome: "unknown", ref: lookup.ref, reason: "shutdown" }),
			);
	}
	private async lookup(ref: SubmissionRef, control: OperationControl): Promise<FinalReceiptEvent> {
		const key = `${ref.chainId}:${ref.wallet.toLowerCase()}:${ref.nonce}:${ref.operationId}:${[...ref.hashes].sort().join(",")}`;
		let lookup = this.lookups.get(this.keys.get(key) ?? "");
		if (!lookup) lookup = this.createLookup(key, ref, control.deadlineMs);
		lookup.users++;
		lookup.deadlineMs = Math.max(lookup.deadlineMs, control.deadlineMs);
		this.track(lookup);
		try {
			return resultOrRevert(await guarded(lookup.result.promise, control, "tracking"));
		} finally {
			lookup.users--;
			if (lookup.users === 0) {
				this.runtime.tracker.untrack({ operationId: lookup.id });
				this.lookups.delete(lookup.id);
				this.keys.delete(key);
			}
		}
	}
	private createLookup(key: string, ref: SubmissionRef, deadlineMs: number): Lookup {
		if (this.lookups.size >= this.runtime.config.maxTrackedOperations)
			throw new TrackedCapacityError({
				limit: this.runtime.config.maxTrackedOperations,
				inUse: this.lookups.size,
			});
		const lookup: Lookup = {
			anchor: clockTimeAnchor(this.runtime.clock),
			key,
			ref,
			id: `lookup:${randomUUID()}`,
			revision: 0,
			deadlineMs,
			result: deferred(),
			users: 0,
		};
		this.lookups.set(lookup.id, lookup);
		this.keys.set(key, lookup.id);
		return lookup;
	}
	private track(lookup: Lookup): void {
		if (this.runtime.sealed || lookup.result.settled) return;
		this.runtime.tracker.track({
			ref: { ...lookup.ref, operationId: lookup.id },
			revision: lookup.revision,
			trackingDeadlineMs: lookup.deadlineMs,
			expired: false,
			inclusion: lookup.inclusion,
		});
	}
}
/** Outcomes come only from the retained record whose own hashes include the ref's; disjoint hashes mean the ID was reused. */
function assertSameOperation(stored: SubmissionRef, ref: SubmissionRef): void {
	if (!ref.hashes.some((hash) => stored.hashes.includes(hash)))
		throw new InvalidTransactionError({ field: "ref", reason: "superseded" });
	if (
		stored.chainId !== ref.chainId ||
		stored.wallet.toLowerCase() !== ref.wallet.toLowerCase() ||
		stored.nonce !== ref.nonce
	)
		throw new InvalidTransactionError({ field: "ref", reason: "mismatch" });
}

function resultOrRevert(event: FinalReceiptEvent): FinalReceiptEvent {
	if (event.finality.receipt.status === 0)
		throw new TransactionRevertedError({ ref: event.ref, finality: event.finality });
	return event;
}
