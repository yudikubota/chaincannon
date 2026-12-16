import type { Hash } from "viem";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	InternalOperationTiming,
	InternalRecoveryRecord,
	InternalSignedAttempt,
	PreparedIntent,
	QuotedTransaction,
	SubmissionFailure,
	SubmissionRef,
	UnknownSubmission,
	WalletIdentity,
} from "./lifecycle-types.js";
import type { NonceReservation } from "./nonce-ledger-types.js";
import type { ExposureSummary } from "./rpc-types.js";

export type OperationState =
	| { readonly phase: "preparing" }
	| { readonly phase: "prepared"; readonly quoted: QuotedTransaction }
	| {
			readonly phase: "reserved";
			readonly quoted: QuotedTransaction;
			readonly reservation: NonceReservation;
	  }
	| { readonly phase: "signed"; readonly ref: SubmissionRef }
	| {
			readonly phase: "broadcast";
			readonly ref: SubmissionRef;
			readonly outcome: "ambiguous" | "accepted";
	  }
	| {
			readonly phase: "included";
			readonly ref: SubmissionRef;
			readonly inclusion: InternalInclusionEvidence;
	  }
	| {
			readonly phase: "final";
			readonly ref: SubmissionRef;
			readonly finality: InternalFinalityEvidence;
	  }
	| { readonly phase: "dropped"; readonly failure: UnknownSubmission }
	| { readonly phase: "rejected" | "failed-before-broadcast"; readonly failure: SubmissionFailure };
export interface OperationRecord {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly runId?: string;
	readonly revision: number;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
	readonly timing: InternalOperationTiming;
	readonly firstBroadcastAtMs?: number;
	readonly trackingDeadlineMs?: number;
	readonly intent?: PreparedIntent;
	readonly reservation?: NonceReservation;
	readonly state: OperationState;
	readonly attempts: readonly InternalSignedAttempt[];
	readonly exposures: readonly ExposureSummary[];
	readonly replacementsCreated: number;
	readonly submitted: boolean;
	readonly expired: boolean;
}
export interface CreateOperation {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly runId?: string;
}
/** Full immutable replacement, validated atomically against expectedRevision; docs/design/reliability.md §1. */
export interface TransitionOperation {
	readonly operationId: string;
	readonly expectedRevision: number;
	readonly next: Omit<
		OperationRecord,
		"operationId" | "wallet" | "runId" | "revision" | "createdAtMs" | "updatedAtMs"
	>;
}
export interface OperationLookup {
	readonly operationId: string;
}
export interface HashLookup {
	readonly chainId: number;
	readonly hash: Hash;
}
export interface OperationChange extends OperationLookup {
	readonly afterRevision: number;
	readonly signal: AbortSignal;
}
export interface StoreStats {
	readonly unresolved: number;
	readonly terminal: number;
	readonly hashAliases: number;
	readonly waiters: number;
}
export interface RecoveryExport {
	readonly runId?: string;
}
export interface PruneResult {
	readonly evictedOperationIds: readonly string[];
}
export type RecoveryManifest = readonly InternalRecoveryRecord[];
