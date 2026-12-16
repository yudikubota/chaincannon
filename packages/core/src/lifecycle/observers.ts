import type { Hash } from "viem";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedLifecycleEventMap as LifecycleEventMap,
	AdvancedLifecycleObserver as LifecycleObserver,
	AdvancedReplacementEvent as ReplacementEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "../advanced-lifecycle-events.js";
import { InvalidTransactionError } from "../error-classes.js";
import type { AttemptMetadata, DiagnosticEvent } from "../lifecycle-events.js";
import type { InternalSignedAttempt } from "../lifecycle-types.js";
import type { OperationRecord } from "../transaction-store-types.js";
import { safeCause } from "./async-control.js";
import type { Runtime } from "./operation.js";
import { reference } from "./operation.js";
import { epochTime, publicFinality, publicTiming, type TimeAnchor } from "./public-time.js";

export class ObserverHub {
	private readonly listeners = new Map<
		keyof LifecycleEventMap,
		Set<(event: never) => void | Promise<void>>
	>();
	constructor(private readonly diagnostic?: (event: DiagnosticEvent) => void | Promise<void>) {}
	on<K extends keyof LifecycleEventMap>(key: K, listener: LifecycleObserver<K>): void {
		const set = this.listeners.get(key) ?? new Set<(event: never) => void | Promise<void>>();
		set.add(listener as (event: never) => void | Promise<void>);
		this.listeners.set(key, set);
	}
	off<K extends keyof LifecycleEventMap>(key: K, listener: LifecycleObserver<K>): void {
		this.listeners.get(key)?.delete(listener as (event: never) => void | Promise<void>);
	}
	publish<K extends keyof LifecycleEventMap>(
		key: K,
		event: LifecycleEventMap[K],
		hook?: (snapshot: LifecycleEventMap[K]) => void | Promise<void>,
	): void {
		const snapshot = cloneNotification(event);
		const listeners = [...(this.listeners.get(key) ?? [])];
		queueMicrotask(() => {
			for (const listener of listeners) this.invoke(() => listener(snapshot as never), key);
			if (hook) this.invoke(() => hook(snapshot), key);
		});
	}
	report(
		error: unknown,
		component = "observer",
		context: Partial<Pick<DiagnosticEvent, "operationId" | "reason" | "cause">> = {},
	): void {
		const cause = Object.freeze(context.cause ?? safeCause(error));
		const event = Object.freeze({ ...context, component, cause });
		this.contain(() => this.diagnostic?.(event));
		for (const listener of this.listeners.get("diagnostic") ?? [])
			this.contain(() => listener(event as never));
	}
	clear(): void {
		this.listeners.clear();
	}
	private invoke(callback: () => void | Promise<void>, key: keyof LifecycleEventMap): void {
		try {
			Promise.resolve(callback()).catch((error) => {
				if (key !== "diagnostic") this.report(error);
			});
		} catch (error) {
			if (key !== "diagnostic") this.report(error);
		}
	}
	private contain(callback: () => void | Promise<void>): void {
		try {
			void Promise.resolve(callback()).catch(() => {});
		} catch {
			/* A diagnostic must never recurse. */
		}
	}
}

function cloneNotification<T>(value: T, seen = new WeakMap<object, object>()): T {
	if (value === null || typeof value !== "object") return value;
	const previous = seen.get(value);
	if (previous) return previous as T;
	const copy: object = Array.isArray(value)
		? []
		: (Object.create(Object.getPrototypeOf(value) as object | null) as object);
	seen.set(value, copy);
	for (const key of Reflect.ownKeys(value)) {
		if (Array.isArray(copy) && key === "length") continue;
		Object.defineProperty(copy, key, {
			value: cloneNotification(Reflect.get(value, key) as unknown, seen),
			enumerable: Object.getOwnPropertyDescriptor(value, key)?.enumerable,
		});
	}
	return Object.freeze(copy) as T;
}

export function attemptMetadata(
	record: OperationRecord,
	attempt: InternalSignedAttempt,
	anchor: TimeAnchor,
): AttemptMetadata {
	const exposure = record.exposures.find((summary) => summary.hash === attempt.hash);
	const evidence = exposure?.lastEvidence;
	return Object.freeze({
		hash: attempt.hash,
		fees: attempt.transaction.fees,
		createdAtEpochMs: epochTime(anchor, attempt.createdAtMs),
		state: attemptState(record, attempt),
		endpoint:
			evidence &&
			Object.freeze({
				endpointId: evidence.endpointId,
				endpointLabel: evidence.endpointLabel,
			}),
	});
}
function attemptState(
	record: OperationRecord,
	attempt: InternalSignedAttempt,
): AttemptMetadata["state"] {
	if (record.state.phase === "final")
		return record.state.finality.receipt.transactionHash === attempt.hash ? "final" : "replaced";
	if (
		record.state.phase === "included" &&
		record.state.inclusion.receipt.transactionHash === attempt.hash
	)
		return "included";
	const exposure = record.exposures.find((summary) => summary.hash === attempt.hash);
	if (exposure?.accepted) return "accepted";
	if (exposure?.uncertain || exposure?.pendingInvocation) return "ambiguous";
	return "signed";
}

export interface ReplacementNotification {
	readonly record: OperationRecord;
	readonly hash: Hash;
	readonly previousHash: Hash;
	readonly reason: ReplacementEvent["reason"];
}
export function notifyReplacement(runtime: Runtime, input: ReplacementNotification): void {
	const { record, hash, previousHash, reason } = input;
	const event: ReplacementEvent = Object.freeze({
		operationId: record.operationId,
		revision: record.revision,
		ref: reference(record),
		hash,
		previousHash,
		reason,
		late: record.expired,
		runId: record.runId,
	});
	const entry = logEntry(record, runtime.timeAnchor);
	runtime.observers.publish("replaced", event, (snapshot) =>
		runtime.hooks.onTxReplaced(entry, snapshot),
	);
}

export function logEntry(record: OperationRecord, anchor: TimeAnchor): TransactionLogEntry {
	const state = record.state.phase;
	return Object.freeze({
		operationId: record.operationId,
		wallet: record.wallet,
		runId: record.runId,
		revision: record.revision,
		phase: state,
		ref:
			record.reservation ||
			record.state.phase === "final" ||
			((record.state.phase === "rejected" || record.state.phase === "failed-before-broadcast") &&
				record.state.failure.ref)
				? reference(record)
				: undefined,
		createdAtEpochMs: record.timing.createdAtEpochMs,
		updatedAtEpochMs: record.timing.updatedAtEpochMs ?? record.timing.createdAtEpochMs,
		firstBroadcastAtEpochMs: record.timing.firstBroadcastAtEpochMs,
		timing: publicTiming(record),
		attempts: Object.freeze(
			record.attempts.map((attempt) => attemptMetadata(record, attempt, anchor)),
		),
		broadcastInvocationCount: record.exposures.reduce(
			(total, exposure) => total + (exposure.broadcastInvocationCount ?? 0),
			0,
		),
	});
}
export function finalEvent(record: OperationRecord, anchor: TimeAnchor): FinalReceiptEvent {
	if (record.state.phase !== "final")
		throw new InvalidTransactionError({ field: "state", reason: "mismatch" });
	const first = record.firstBroadcastAtMs ?? record.createdAtMs;
	const included = record.timing.includedAtMs ?? record.updatedAtMs;
	return {
		operationId: record.operationId,
		revision: record.revision,
		ref: reference(record),
		hash: record.state.finality.receipt.transactionHash,
		runId: record.runId,
		late: record.expired,
		finality: publicFinality({
			evidence: record.state.finality,
			anchor,
		}),
		latency: {
			submissionLatencyMs: Math.max(0, (record.timing.acceptedAtMs ?? included) - first),
			inclusionLatencyMs: Math.max(0, included - first),
			finalityLatencyMs: Math.max(0, record.updatedAtMs - included),
			endToEndLatencyMs: record.updatedAtMs - record.createdAtMs,
		},
	};
}
