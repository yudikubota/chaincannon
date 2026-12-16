import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedIncludedEvent as IncludedEvent,
	AdvancedReplacementEvent as ReplacementEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "../advanced-lifecycle-events.js";
import type { SubmissionFailedError, SubmissionUnknownError } from "../error-classes.js";
import type { SubmissionRef, TransactionRequest, WalletIdentity } from "../lifecycle-types.js";
import type { RecoveryRecord } from "../public-lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";

export interface BeforeSignInput {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly request: TransactionRequest;
	readonly control: OperationControl;
}
export interface BroadcastCheckpoint {
	readonly record: RecoveryRecord;
	readonly control: OperationControl;
}
export interface FundingRequest {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly requiredBalanceWei: bigint;
	readonly control: OperationControl;
}
export type FundingDecision =
	| { readonly kind: "funded"; readonly ref: SubmissionRef }
	| { readonly kind: "reject"; readonly reason: string }
	| { readonly kind: "unknown"; readonly ref: SubmissionRef };
export interface ControlHooks {
	/** Runs before quote/estimate; returned input cannot carry nonce or chain. docs/design/reliability.md §0 A1. */
	beforeSign?(input: BeforeSignInput): Promise<TransactionRequest>;
	beforeBroadcast?(input: BroadcastCheckpoint): Promise<void>;
	onFundingRequired?(input: FundingRequest): Promise<FundingDecision>;
}
export interface CloseContext {
	readonly mode: "drain" | "cancel";
	readonly control: OperationControl;
}
/** Protected extension hooks; observer methods are isolated. docs/design/reliability.md §8. */
export interface LifecycleHooks {
	onTxSubmitted(entry: TransactionLogEntry, submitLatencyMs: number): void | Promise<void>;
	onTxConfirmed(entry: TransactionLogEntry, event: FinalReceiptEvent): void | Promise<void>;
	onTxReverted(entry: TransactionLogEntry, event: FinalReceiptEvent): void | Promise<void>;
	onTxFailed(entry: TransactionLogEntry, failure: SubmissionFailedError): void | Promise<void>;
	onTxDropped(entry: TransactionLogEntry, failure: SubmissionUnknownError): void | Promise<void>;
	onTxIncluded(entry: TransactionLogEntry, event: IncludedEvent): void | Promise<void>;
	onTxReplaced(entry: TransactionLogEntry, event: ReplacementEvent): void | Promise<void>;
	onTxUncertain(entry: TransactionLogEntry, failure: SubmissionUnknownError): void | Promise<void>;
	/** Awaited shutdown control hook, not an observer. */
	onClosing(context: CloseContext): Promise<void>;
}
