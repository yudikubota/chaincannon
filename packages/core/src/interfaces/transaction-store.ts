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
import type { Clock } from "./clock.js";

export interface TransactionStoreOptions {
	readonly clock: Clock;
	readonly retentionTtlMs: number;
	readonly retentionMaxEntries: number;
	/** Execution tracked limit plus maintenanceSlots; admission partitions the two pools. */
	readonly maxTrackedOperations: number;
}
export interface TransactionStore {
	/** Duplicate retained IDs throw DuplicateOperationError; never overwrite a live operation. */
	create(input: CreateOperation): OperationRecord;
	get(input: OperationLookup): OperationRecord | undefined;
	findByHash(input: HashLookup): OperationRecord | undefined;
	transition(input: TransitionOperation): OperationRecord;
	/** Atomic check-and-register; abort removes this waiter only. docs/design/reliability.md §5. */
	waitForChange(input: OperationChange): Promise<OperationRecord>;
	exportUnresolved(input: RecoveryExport): RecoveryManifest;
	/** Only terminal records; remove aliases, bytes and waiters with each record. */
	prune(): PruneResult;
	stats(): StoreStats;
}
