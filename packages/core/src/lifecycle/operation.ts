import type { CancelledOperation } from "../error-classes.js";
import {
	InvalidTransactionError,
	LifecycleStateError,
	OperationNotFoundError,
} from "../error-classes.js";
import type {
	AdmissionController,
	AdmissionLease,
	WalletGate,
	WalletPause,
} from "../interfaces/admission-controller.js";
import type { BroadcastEngine } from "../interfaces/broadcast-engine.js";
import type { CancellationFactory, CancellationScope } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { ConfirmationTracker } from "../interfaces/confirmation-tracker.js";
import type { LifecycleHooks } from "../interfaces/lifecycle-hooks.js";
import type { NonceLedger } from "../interfaces/nonce-ledger.js";
import type { RpcExecutor } from "../interfaces/rpc-executor.js";
import type { TransactionPreparer } from "../interfaces/transaction-preparer.js";
import type { TransactionStore } from "../interfaces/transaction-store.js";
import type { SubmissionFailure, SubmissionRef, TransactionRequest } from "../lifecycle-types.js";
import type { NonceReservation } from "../nonce-ledger-types.js";
import type { OperationRecord, TransitionOperation } from "../transaction-store-types.js";
import type { Deferred } from "./async-control.js";
import { checkControl, deferred, guarded } from "./async-control.js";
import type { ConfirmationWaits } from "./confirmation-waits.js";
import type { ObserverHub } from "./observers.js";
import type { PluginRegistry } from "./plugins.js";
import type { TimeAnchor } from "./public-time.js";
import type { ResolvedConfig } from "./setup.js";

export interface Components {
	rpc: RpcExecutor;
	ledger: NonceLedger;
	store: TransactionStore;
	admission: AdmissionController;
	preparer: TransactionPreparer;
	broadcaster: BroadcastEngine;
	tracker: ConfirmationTracker;
}
export interface Runtime extends Components {
	config: ResolvedConfig;
	clock: Clock;
	cancellation: CancellationFactory;
	plugins: PluginRegistry;
	observers: ObserverHub;
	hooks: LifecycleHooks;
	root: AbortController;
	operations: Map<string, Operation>;
	tasks: Set<Promise<unknown>>;
	sealed: boolean;
	closed: boolean;
	closing: boolean;
	progress: Deferred<void>;
	/** Taken once from `clock`; converts component monotonic readings to epoch ms. */
	readonly timeAnchor: TimeAnchor;
	/** Read-only confirmation waits, set once initialization builds them. */
	waits?: ConfirmationWaits;
}
export interface OperationInput {
	runtime: Runtime;
	id: string;
	lease: AdmissionLease;
	parentSignal: AbortSignal;
}
export interface ScopeInput {
	stage: CancelledOperation["stage"];
	timeoutMs: number;
	background?: boolean;
}

/** One owner for an operation's serial mutations and cancelable stage scopes. docs/design/reliability.md §1, §6. */
export class Operation {
	readonly id: string;
	readonly lease: AdmissionLease;
	readonly parentSignal: AbortSignal;
	readonly submitted = deferred<SubmissionRef>();
	readonly checkpointed = new Set<string>();
	readonly reportedReplacementLimits = new Set<"replacement-limit" | "absolute-cap">();
	private tail: Promise<void> = Promise.resolve();
	private currentScope: CancellationScope;
	private stage: CancelledOperation["stage"] = "preparation";
	private readonly nonceReleases = new Map<string, Promise<void>>();
	reservation?: NonceReservation;
	gate?: WalletGate;
	request?: TransactionRequest;
	working = true;
	nextRepairAtMs: number;
	lastStage: SubmissionFailure["stage"] = "preparation";
	forceReplacement = false;
	cleanupOnly = false;
	cleanupFailure?: SubmissionFailure;
	originalFailure?: unknown;
	reservationPending = false;
	constructor(private readonly input: OperationInput) {
		this.id = input.id;
		this.lease = input.lease;
		this.parentSignal = input.parentSignal;
		this.currentScope = input.runtime.cancellation.create({
			parentSignal: input.parentSignal,
			deadlineMs: input.runtime.clock.now() + input.runtime.config.preparationTimeoutMs,
		});
		this.nextRepairAtMs = input.runtime.clock.now() + input.runtime.config.replacement.afterMs;
	}
	get scope(): CancellationScope {
		return this.currentScope;
	}
	get runtime(): Runtime {
		return this.input.runtime;
	}
	wait<T>(work: Promise<T>): Promise<T> {
		return guarded(work, this.scope.control, this.stage);
	}
	setStage(stage: CancelledOperation["stage"]): void {
		this.stage = stage;
	}
	serialize<T>(action: () => Promise<T>): Promise<T> {
		const work = this.tail.then(() => {
			const owner = this.runtime.operations.get(this.id);
			if (this.runtime.closed || (owner && owner !== this))
				throw new LifecycleStateError({ state: "closed", action: "send" });
			return action();
		});
		this.tail = work.then(
			() => {},
			() => {},
		);
		return this.trackTask(work);
	}
	trackTask<T>(task: Promise<T>): Promise<T> {
		this.runtime.tasks.add(task);
		const finished = () => {
			this.runtime.tasks.delete(task);
			this.runtime.progress.resolve();
		};
		void task.then(finished, finished);
		return task;
	}
	ensureLive(): void {
		if (this.runtime.sealed || this.runtime.operations.get(this.id) !== this)
			throw new LifecycleStateError({ state: "closed", action: "send" });
		checkControl(this.runtime.clock, this.scope.control, this.stage);
	}
	assertMutable(): void {
		if (this.runtime.closed || this.runtime.operations.get(this.id) !== this)
			throw new LifecycleStateError({ state: "closed", action: "send" });
	}
	async withScope<T>(input: ScopeInput, action: () => Promise<T>): Promise<T> {
		this.scope.dispose();
		this.stage = input.stage;
		this.currentScope = this.runtime.cancellation.create({
			parentSignal: input.background ? this.runtime.root.signal : this.parentSignal,
			deadlineMs: this.runtime.clock.now() + input.timeoutMs,
		});
		try {
			this.ensureLive();
			return await action();
		} finally {
			this.scope.dispose();
		}
	}
	releaseGate(): void {
		this.gate?.release();
		this.gate = undefined;
	}
	record(): OperationRecord {
		const record = this.runtime.store.get({ operationId: this.id });
		if (!record) throw new OperationNotFoundError({ operationId: this.id });
		return record;
	}
	patch(changes: Partial<TransitionOperation["next"]>): OperationRecord {
		this.assertMutable();
		const record = this.record();
		const next = this.runtime.store.transition({
			operationId: this.id,
			expectedRevision: record.revision,
			next: {
				...record,
				...changes,
				timing: stampUpdated(this.runtime, changes.timing ?? record.timing),
			},
		});
		refreshTracking(this.runtime, next);
		return next;
	}
	/** A returned reservation is owned before any liveness check; cleanup is idempotent. */
	ownReservation(reservation: NonceReservation): void {
		this.reservation = reservation;
	}
	releaseNonce(
		reason: Parameters<NonceLedger["releaseUnbroadcast"]>[0]["reason"],
		reservation = this.reservation,
	): Promise<void> {
		if (!reservation) return Promise.resolve();
		const existing = this.nonceReleases.get(reservation.reservationId);
		if (existing) return existing;
		const task = Promise.resolve()
			.then(() => this.runtime.ledger.releaseUnbroadcast({ reservation, reason }))
			.catch((error: unknown) => {
				if (this.nonceReleases.get(reservation.reservationId) === task)
					this.nonceReleases.delete(reservation.reservationId);
				throw error;
			});
		this.nonceReleases.set(reservation.reservationId, task);
		return this.trackTask(task);
	}
}

export function stampUpdated(
	runtime: Runtime,
	timing: OperationRecord["timing"],
): OperationRecord["timing"] {
	return { ...timing, updatedAtEpochMs: runtime.clock.epochMs() };
}

export function walletPause(op: Operation, reason: WalletPause["reason"]): WalletPause {
	return { wallet: op.lease.wallet, operationId: op.id, leaseId: op.lease.leaseId, reason };
}

export function reference(record: OperationRecord): SubmissionRef {
	if (record.state.phase === "final") return record.state.ref;
	if (record.state.phase === "rejected" || record.state.phase === "failed-before-broadcast") {
		if (record.state.failure.ref) return record.state.failure.ref;
	}
	if (!record.reservation)
		throw new InvalidTransactionError({ field: "reservation", reason: "missing" });
	return Object.freeze({
		operationId: record.operationId,
		chainId: record.wallet.chainId,
		wallet: record.wallet.address,
		nonce: record.reservation.nonce,
		hashes: Object.freeze(record.attempts.map((attempt) => attempt.hash)),
	});
}
export function terminal(record: OperationRecord): boolean {
	return ["final", "rejected", "failed-before-broadcast"].includes(record.state.phase);
}
export function exposed(record: OperationRecord): boolean {
	return record.exposures.some((summary) => summary.invocationCount > 0);
}
export function refreshTracking(runtime: Runtime, record: OperationRecord): void {
	if (runtime.sealed || !exposed(record) || terminal(record)) return;
	runtime.tracker.track({
		ref: reference(record),
		revision: record.revision,
		trackingDeadlineMs:
			record.trackingDeadlineMs ?? runtime.clock.now() + runtime.config.trackingTimeoutMs,
		expired: record.expired,
		inclusion: record.state.phase === "included" ? record.state.inclusion : undefined,
	});
}
