import type { Address, Hash, Hex } from "viem";

export type StartupPending = "wait" | "error";
export type LifecycleState = "new" | "initializing" | "open" | "closing" | "closed";
export type OperationPhase =
	| "preparing"
	| "prepared"
	| "reserved"
	| "signed"
	| "broadcast"
	| "included"
	| "final"
	| "dropped"
	| "rejected"
	| "failed-before-broadcast";

export interface WalletIdentity {
	readonly chainId: number;
	readonly address: Address;
}

export type ResolvedFees =
	| { readonly type: "legacy"; readonly gasPrice: bigint }
	| {
			readonly type: "eip1559";
			readonly maxFeePerGas: bigint;
			readonly maxPriorityFeePerGas: bigint;
	  };
export type FeeSpec = { readonly type: "auto" } | ResolvedFees;

export interface TransactionRequest {
	readonly to: Address;
	readonly value?: bigint;
	readonly data?: Hex;
	readonly gas?: bigint;
	readonly fees?: FeeSpec;
}

export interface PreparedIntent extends WalletIdentity {
	readonly to: Address;
	readonly value: bigint;
	readonly data: Hex;
	readonly gas: bigint;
	readonly fees: ResolvedFees;
}

export interface PreparedTransaction extends PreparedIntent {
	readonly nonce: number;
}

/** Component-side shape: `*AtMs` fields are monotonic `Clock.now()` readings. Root exports the epoch form. */
export interface InternalFeeQuote {
	readonly fees: ResolvedFees;
	readonly blockNumber: number;
	readonly blockHash: Hash;
	readonly quotedAtMs: number;
	readonly expiresAtMs: number;
	readonly baseFeePerGas?: bigint;
}

/** Nonce-free preparation runs outside the wallet gate; docs/design/reliability.md §0 A1. */
export interface QuotedTransaction {
	readonly operationId: string;
	readonly intent: PreparedIntent;
	readonly quote: InternalFeeQuote;
	/** Gas as proposed to the GasPolicy, before any policy override; safe to reuse as a requote input. */
	readonly proposedGas?: bigint;
}

/** Component-side shape: `*AtMs` fields are monotonic `Clock.now()` readings. Root exports the epoch form. */
export interface InternalSignedAttempt {
	readonly hash: Hash;
	readonly serialized: Hex;
	readonly transaction: PreparedTransaction;
	readonly createdAtMs: number;
	readonly attemptIndex: number;
}

export interface SubmissionRef {
	readonly operationId: string;
	readonly chainId: number;
	readonly wallet: Address;
	readonly nonce: number;
	readonly hashes: readonly Hash[];
}

export interface EndpointIdentity {
	readonly endpointId: string;
	readonly endpointLabel: string;
}

export interface Receipt {
	readonly transactionHash: Hash;
	readonly blockNumber: number;
	readonly blockHash: Hash;
	readonly status: 0 | 1;
	readonly gasUsed: bigint;
	readonly effectiveGasPrice: bigint;
}

export interface ChainHead {
	readonly number: number;
	readonly hash: Hash;
	readonly timestampSeconds: number;
	readonly gasLimit: bigint;
	readonly baseFeePerGas?: bigint;
}

/** Component-side shape: `*AtMs` fields are monotonic `Clock.now()` readings. Root exports the epoch form. */
export interface InternalInclusionEvidence extends EndpointIdentity {
	readonly receipt: Receipt;
	readonly blockTimestampSeconds: number;
	readonly observedAtMs: number;
}

/** `*AtEpochMs` are wall-clock readings taken when written; `*AtMs` are monotonic. */
export interface InternalOperationTiming {
	readonly createdAtEpochMs: number;
	readonly updatedAtEpochMs?: number;
	readonly firstBroadcastAtEpochMs?: number;
	readonly acceptedAtMs?: number;
	readonly acceptedAtEpochMs?: number;
	readonly includedAtMs?: number;
	readonly includedAtEpochMs?: number;
	readonly finalizedAtMs?: number;
	readonly finalizedAtEpochMs?: number;
}

/** Component-side shape: `*AtMs` fields are monotonic `Clock.now()` readings. Root exports the epoch form. */
export interface InternalFinalityEvidence extends InternalInclusionEvidence {
	readonly canonicalBlockHash: Hash;
	readonly observedHead: ChainHead;
	readonly confirmations: number;
}

export interface SanitizedCause {
	readonly name: string;
	readonly message: string;
	readonly code?: string | number;
}

export type FailureCategory =
	| "validation"
	| "estimation"
	| "policy"
	| "signing"
	| "checkpoint"
	| "cancelled"
	| "deadline"
	| "shutdown"
	| "capacity"
	| "rpc"
	| "paused"
	| "nonce"
	| "state"
	| "preparation"
	| "cleanup"
	| "unknown"
	| "rpc-rejected";

export interface SubmissionFailure {
	readonly operationId: string;
	readonly outcome: "not-submitted";
	readonly stage: "admission" | "preparation" | "signing" | "checkpoint" | "rejection";
	readonly category: FailureCategory;
	readonly message: string;
	readonly ref?: SubmissionRef;
	readonly cause?: SanitizedCause;
}

export type UnknownReason =
	| "broadcast-budget"
	| "tracking-deadline"
	| "nonce-conflict"
	| "shutdown"
	| "cancelled"
	| "wait-timeout"
	| "tracking-error";

export interface UnknownSubmission {
	readonly outcome: "unknown";
	readonly ref: SubmissionRef;
	readonly reason: UnknownReason;
	readonly cause?: SanitizedCause;
}

/** Store export with monotonic attempts; the public close manifest uses `RecoveryRecord`. */
export interface InternalRecoveryRecord {
	readonly ref: SubmissionRef;
	readonly intent: PreparedTransaction;
	readonly attempts: readonly InternalSignedAttempt[];
	readonly state: "signed" | "broadcast" | "included" | "dropped";
}

export interface CloseOptions {
	readonly mode?: "drain" | "cancel";
	readonly timeoutMs?: number;
}

export interface CleanupFailure {
	readonly component: string;
	readonly cause: SanitizedCause;
}
