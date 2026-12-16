import {
	DuplicateOperationError,
	InvalidTransactionError,
	OperationCancelledError,
	OperationNotFoundError,
	RevisionConflictError,
	TrackedCapacityError,
} from "../error-classes.js";
import type { TransactionStore, TransactionStoreOptions } from "../interfaces/transaction-store.js";
import type { InternalRecoveryRecord } from "../lifecycle-types.js";
import { canRetryOperation } from "../operation-retry.js";
import type {
	CreateOperation,
	HashLookup,
	OperationChange,
	OperationLookup,
	OperationRecord,
	PruneResult,
	RecoveryExport,
	RecoveryManifest,
	StoreStats,
	TransitionOperation,
} from "../transaction-store-types.js";
import {
	aliasKey,
	immutable,
	recordRef,
	retainedTerminal,
	terminal,
} from "./transaction-store-records.js";
import { validateStoreTransition } from "./transaction-store-validation.js";

interface ChangeWaiter {
	readonly afterRevision: number;
	readonly signal: AbortSignal;
	readonly resolve: (record: OperationRecord) => void;
	readonly reject: (error: OperationCancelledError) => void;
	readonly onAbort: () => void;
}

/** Stable, revision-checked operation snapshots with bounded terminal retention. */
export class InMemoryTransactionStore implements TransactionStore {
	private readonly records = new Map<string, OperationRecord>();
	private readonly aliases = new Map<string, string>();
	private readonly waiters = new Map<string, Set<ChangeWaiter>>();
	private readonly terminalLru = new Map<string, true>();
	/** Terminal timestamps are monotonic; reads reorder only terminalLru. */
	private readonly terminalExpiry = new Map<string, number>();
	private unresolved = 0;

	constructor(private readonly options: TransactionStoreOptions) {}

	create(input: CreateOperation): OperationRecord {
		this.prune();
		const existing = this.records.get(input.operationId);
		if (existing && !canRetryOperation(existing))
			throw new DuplicateOperationError({
				operationId: input.operationId,
				ref: recordRef(existing),
			});
		if (this.unresolved >= this.options.maxTrackedOperations)
			throw new TrackedCapacityError({
				limit: this.options.maxTrackedOperations,
				inUse: this.unresolved,
			});
		if (existing) this.evict(input.operationId, []);
		const now = this.options.clock.now();
		const record = immutable<OperationRecord>({
			operationId: input.operationId,
			wallet: input.wallet,
			runId: input.runId,
			revision: 0,
			createdAtMs: now,
			updatedAtMs: now,
			timing: { createdAtEpochMs: this.options.clock.epochMs() },
			state: { phase: "preparing" },
			attempts: [],
			exposures: [],
			replacementsCreated: 0,
			submitted: false,
			expired: false,
		});
		this.records.set(input.operationId, record);
		this.unresolved++;
		return record;
	}

	get(input: OperationLookup): OperationRecord | undefined {
		this.prune();
		const record = this.records.get(input.operationId);
		if (record && terminal(record)) this.touchTerminal(input.operationId);
		return record;
	}

	findByHash(input: HashLookup): OperationRecord | undefined {
		this.prune();
		const id = this.aliases.get(aliasKey(input.chainId, input.hash));
		return id ? this.get({ operationId: id }) : undefined;
	}

	transition(input: TransitionOperation): OperationRecord {
		const previous = this.records.get(input.operationId);
		if (!previous) throw new OperationNotFoundError({ operationId: input.operationId });
		if (previous.revision !== input.expectedRevision)
			throw new RevisionConflictError({
				operationId: input.operationId,
				expectedRevision: input.expectedRevision,
				actualRevision: previous.revision,
			});
		validateStoreTransition(previous, input.next);
		for (const attempt of input.next.attempts) {
			const key = aliasKey(previous.wallet.chainId, attempt.hash);
			const owner = this.aliases.get(key);
			if (owner && owner !== input.operationId)
				throw new InvalidTransactionError({ field: "attempts.hash", reason: "mismatch" });
		}
		const record = immutable<OperationRecord>({
			...input.next,
			operationId: previous.operationId,
			wallet: previous.wallet,
			runId: previous.runId,
			revision: previous.revision + 1,
			createdAtMs: previous.createdAtMs,
			updatedAtMs: this.options.clock.now(),
		});
		this.records.set(input.operationId, terminal(record) ? retainedTerminal(record) : record);
		for (const attempt of record.attempts) {
			const key = aliasKey(record.wallet.chainId, attempt.hash);
			if (terminal(record)) this.aliases.delete(key);
			else this.aliases.set(key, input.operationId);
		}
		if (!terminal(previous) && terminal(record)) {
			this.unresolved--;
			this.terminalExpiry.set(input.operationId, record.updatedAtMs + this.options.retentionTtlMs);
			this.touchTerminal(input.operationId);
		}
		this.notify(input.operationId, record);
		if (terminal(record)) this.prune();
		return record;
	}

	waitForChange(input: OperationChange): Promise<OperationRecord> {
		const record = this.get({ operationId: input.operationId });
		if (!record) throw new OperationNotFoundError({ operationId: input.operationId });
		if (record.revision > input.afterRevision) return Promise.resolve(record);
		if (input.signal.aborted)
			return Promise.reject(
				new OperationCancelledError({
					operationId: input.operationId,
					stage: "tracking",
					reason: "caller",
				}),
			);
		return new Promise<OperationRecord>((resolve, reject) => {
			let waiter: ChangeWaiter;
			const onAbort = () => {
				this.removeWaiter(input.operationId, waiter);
				reject(
					new OperationCancelledError({
						operationId: input.operationId,
						stage: "tracking",
						reason: "caller",
					}),
				);
			};
			waiter = {
				afterRevision: input.afterRevision,
				signal: input.signal,
				resolve,
				reject,
				onAbort,
			};
			const pending = this.waiters.get(input.operationId) ?? new Set<ChangeWaiter>();
			pending.add(waiter);
			this.waiters.set(input.operationId, pending);
			input.signal.addEventListener("abort", onAbort, { once: true });
			if (input.signal.aborted) onAbort();
		});
	}

	exportUnresolved(input: RecoveryExport): RecoveryManifest {
		const manifest: InternalRecoveryRecord[] = [];
		for (const record of this.records.values()) {
			if (terminal(record) || (input.runId !== undefined && record.runId !== input.runId)) continue;
			const ref = recordRef(record);
			const first = record.attempts[0];
			if (!ref || !first) continue;
			const phase = record.state.phase;
			const state =
				phase === "included" || phase === "dropped" || phase === "signed" ? phase : "broadcast";
			manifest.push(
				immutable({ ref, intent: first.transaction, attempts: record.attempts, state }),
			);
		}
		return immutable(manifest);
	}

	prune(): PruneResult {
		const evictedOperationIds: string[] = [];
		const now = this.options.clock.now();
		while (true) {
			const oldest = this.terminalExpiry.entries().next().value;
			if (!oldest || oldest[1] > now) break;
			this.evict(oldest[0], evictedOperationIds);
		}
		while (this.terminalLru.size > this.options.retentionMaxEntries) {
			const oldest = this.terminalLru.keys().next().value;
			if (oldest === undefined) break;
			this.evict(oldest, evictedOperationIds);
		}
		return { evictedOperationIds };
	}

	stats(): StoreStats {
		this.prune();
		let waiters = 0;
		for (const set of this.waiters.values()) waiters += set.size;
		return {
			unresolved: this.unresolved,
			terminal: this.terminalLru.size,
			hashAliases: this.aliases.size,
			waiters,
		};
	}

	private touchTerminal(id: string): void {
		this.terminalLru.delete(id);
		this.terminalLru.set(id, true);
	}

	private removeWaiter(id: string, waiter: ChangeWaiter): void {
		const pending = this.waiters.get(id);
		pending?.delete(waiter);
		if (pending?.size === 0) this.waiters.delete(id);
		waiter.signal.removeEventListener("abort", waiter.onAbort);
	}

	private notify(id: string, record: OperationRecord, force = false): void {
		for (const waiter of [...(this.waiters.get(id) ?? [])]) {
			if (!force && record.revision <= waiter.afterRevision) continue;
			this.removeWaiter(id, waiter);
			waiter.resolve(record);
		}
	}

	private evict(id: string, evicted: string[]): void {
		const record = this.records.get(id);
		if (record) {
			this.notify(id, record, true);
			for (const attempt of record.attempts)
				this.aliases.delete(aliasKey(record.wallet.chainId, attempt.hash));
			this.records.delete(id);
			evicted.push(id);
		}
		this.terminalLru.delete(id);
		this.terminalExpiry.delete(id);
	}
}
