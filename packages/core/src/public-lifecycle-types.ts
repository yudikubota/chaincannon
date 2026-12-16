import type { Hash, Hex } from "viem";
import type {
	ChainHead,
	CleanupFailure,
	EndpointIdentity,
	PreparedTransaction,
	Receipt,
	ResolvedFees,
	SubmissionRef,
} from "./lifecycle-types.js";

export interface FeeQuote {
	readonly fees: ResolvedFees;
	readonly blockNumber: number;
	readonly blockHash: Hash;
	readonly quotedAtEpochMs: number;
	readonly expiresAtEpochMs: number;
	readonly baseFeePerGas?: bigint;
}
export interface SignedAttempt {
	readonly hash: Hash;
	readonly serialized: Hex;
	readonly transaction: PreparedTransaction;
	readonly createdAtEpochMs: number;
	readonly attemptIndex: number;
}
export interface InclusionEvidence extends EndpointIdentity {
	readonly receipt: Receipt;
	readonly blockTimestampSeconds: number;
	readonly observedAtEpochMs: number;
}
export interface FinalityEvidence extends InclusionEvidence {
	readonly canonicalBlockHash: Hash;
	readonly observedHead: ChainHead;
	readonly confirmations: number;
}
export interface OperationTiming {
	readonly createdAtEpochMs: number;
	readonly firstBroadcastAtEpochMs?: number;
	readonly acceptedAtEpochMs?: number;
	readonly includedAtEpochMs?: number;
	readonly finalizedAtEpochMs?: number;
}
export interface RecoveryRecord {
	readonly ref: SubmissionRef;
	readonly intent: PreparedTransaction;
	readonly attempts: readonly SignedAttempt[];
	readonly state: "signed" | "broadcast" | "included" | "dropped";
}
export interface CloseResult {
	readonly complete: boolean;
	readonly unresolved: readonly RecoveryRecord[];
	readonly cleanupErrors: readonly CleanupFailure[];
}
