import type { WalletIdentity } from "../lifecycle-types.js";
import type {
	CommitAttempt,
	IncludeReservation,
	InitializeWallet,
	NonceReservation,
	QuarantineReservation,
	ReconcileWallet,
	ReconciliationPlan,
	RecordBroadcastResult,
	ReleaseUnbroadcast,
	ReopenReservation,
	ReserveNonce,
	SettleReservation,
	WalletNonceSnapshot,
} from "../nonce-ledger-types.js";
import type { Clock } from "./clock.js";
import type { RpcExecutor } from "./rpc-executor.js";

export interface NonceLedgerOptions {
	readonly clock: Clock;
	readonly rpc: RpcExecutor;
	readonly startupPollIntervalMs: number;
}
export interface NonceLedger {
	/** Coalesce initialization per chain/wallet; no RPC under mutation locks. The startupPending wait ends at `control.deadlineMs` (callers pass now + trackingTimeoutMs). docs/design/reliability.md §2, §0 A2. */
	initialize(input: InitializeWallet): Promise<WalletNonceSnapshot>;
	/** Allocate the smallest safely released nonce before the frontier. */
	reserve(input: ReserveNonce): Promise<NonceReservation>;
	commit(input: CommitAttempt): Promise<void>;
	recordBroadcastResult(input: RecordBroadcastResult): Promise<void>;
	/** Verify the complete invocation history; uncertainty is sticky. docs/design/reliability.md §2. */
	releaseUnbroadcast(input: ReleaseUnbroadcast): Promise<void>;
	reconcile(input: ReconcileWallet): Promise<ReconciliationPlan>;
	markIncluded(input: IncludeReservation): Promise<void>;
	reopen(input: ReopenReservation): Promise<void>;
	settle(input: SettleReservation): Promise<void>;
	quarantine(input: QuarantineReservation): Promise<void>;
	snapshot(input: WalletIdentity): WalletNonceSnapshot;
}
