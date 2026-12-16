import { ReliabilityError } from "./error-base.js";
import type {
	SanitizedCause,
	SubmissionFailure,
	SubmissionRef,
	UnknownSubmission,
	WalletIdentity,
} from "./lifecycle-types.js";
import type { FinalityEvidence } from "./public-lifecycle-types.js";

export type { ReliabilityErrorCategory } from "./error-base.js";
export { ReliabilityError } from "./error-base.js";
export type { ConfigurationFailure } from "./error-config.js";
export { ConfigurationError } from "./error-config.js";
export type { RpcFailureKind, RpcRequestFailure } from "./error-rpc.js";
export { RpcRequestError } from "./error-rpc.js";
export type { DuplicateOperation, InvalidLifecycle, ReplacementLimit } from "./error-state.js";
export {
	DuplicateOperationError,
	LifecycleStateError,
	QueueCapacityError,
	ReplacementLimitError,
	WalletNotInitializedError,
} from "./error-state.js";

export class SubmissionFailedError extends ReliabilityError {
	readonly outcome = "not-submitted" as const;
	readonly stage: SubmissionFailure["stage"];
	readonly operationId: string;
	readonly ref?: SubmissionRef;

	constructor(details: SubmissionFailure, originalCause?: unknown) {
		super(
			"SubmissionFailedError",
			"SUBMISSION_FAILED",
			details.category,
			"Transaction was not submitted",
			details.cause,
			originalCause,
		);
		this.stage = details.stage;
		this.operationId = details.operationId;
		this.ref = details.ref;
	}
}

export class SubmissionUnknownError extends ReliabilityError {
	readonly outcome = "unknown" as const;
	readonly ref: SubmissionRef;
	readonly reason: UnknownSubmission["reason"];

	constructor(details: UnknownSubmission) {
		super(
			"SubmissionUnknownError",
			"SUBMISSION_UNKNOWN",
			"unknown",
			"Transaction outcome is unknown",
			details.cause,
		);
		this.ref = details.ref;
		this.reason = details.reason;
	}
}

export interface RevertedTransaction {
	readonly ref: SubmissionRef;
	readonly finality: FinalityEvidence;
}

export class TransactionRevertedError extends ReliabilityError {
	readonly outcome = "reverted" as const;
	readonly ref: SubmissionRef;
	readonly finality: FinalityEvidence;

	constructor(details: RevertedTransaction) {
		super(
			"TransactionRevertedError",
			"TRANSACTION_REVERTED",
			"reverted",
			"Transaction reverted on chain",
		);
		this.ref = details.ref;
		this.finality = details.finality;
	}
}

export interface ReservationErrorDetails {
	readonly wallet: WalletIdentity;
	readonly reservationId: string;
	readonly operationId: string;
	readonly cause?: SanitizedCause;
}

export class UnsafeNonceReleaseError extends ReliabilityError {
	constructor(readonly details: ReservationErrorDetails) {
		super(
			"UnsafeNonceReleaseError",
			"UNSAFE_NONCE_RELEASE",
			"nonce",
			"Nonce has possible broadcast exposure",
			details.cause,
		);
	}
}

export interface StartupNonceGap {
	readonly wallet: WalletIdentity;
	readonly latestNonce: number;
	readonly pendingNonce: number;
	readonly timeoutMs: number;
}

export class UnreconciledWalletError extends ReliabilityError {
	constructor(readonly details: StartupNonceGap) {
		super(
			"UnreconciledWalletError",
			"UNRECONCILED_WALLET",
			"nonce",
			"Wallet has pending nonce work from another process",
		);
	}
}

export interface PausedWallet {
	readonly wallet: WalletIdentity;
	readonly reason: "quarantine" | "funding" | "nonce-gap" | "nonce-conflict";
}

export class WalletPausedError extends ReliabilityError {
	constructor(readonly details: PausedWallet) {
		super("WalletPausedError", "WALLET_PAUSED", "paused", "Wallet is paused");
	}
}

export interface CapacityLimit {
	readonly limit: number;
	readonly inUse: number;
}

export class TrackedCapacityError extends ReliabilityError {
	constructor(readonly details: CapacityLimit) {
		super(
			"TrackedCapacityError",
			"TRACKED_CAPACITY",
			"capacity",
			"Unresolved operation capacity is full",
		);
	}
}

export interface UnavailableWallets {
	readonly reason: "all-paused" | "none-configured" | "selection-exhausted";
	readonly wallet?: WalletIdentity;
}

export class WalletUnavailableError extends ReliabilityError {
	constructor(readonly details: UnavailableWallets) {
		super(
			"WalletUnavailableError",
			"WALLET_UNAVAILABLE",
			"capacity",
			"No eligible wallet is available",
		);
	}
}

export interface ExpiredQuote {
	readonly operationId: string;
	readonly expiresAtEpochMs: number;
	readonly observedAtEpochMs: number;
}

export class QuoteExpiredError extends ReliabilityError {
	constructor(readonly details: ExpiredQuote) {
		super(
			"QuoteExpiredError",
			"QUOTE_EXPIRED",
			"preparation",
			"Fee quote expired before nonce reservation",
		);
	}
}

export interface RevisionConflict {
	readonly operationId: string;
	readonly expectedRevision: number;
	readonly actualRevision: number;
}

export class RevisionConflictError extends ReliabilityError {
	constructor(readonly details: RevisionConflict) {
		super(
			"RevisionConflictError",
			"REVISION_CONFLICT",
			"state",
			"Operation state changed before transition",
		);
	}
}

export class OperationNotFoundError extends ReliabilityError {
	constructor(readonly details: { readonly operationId: string }) {
		super("OperationNotFoundError", "OPERATION_NOT_FOUND", "state", "Operation was not found");
	}
}

export interface CancelledOperation {
	readonly operationId?: string;
	readonly stage:
		| "initialization"
		| "admission"
		| "preparation"
		| "signing"
		| "checkpoint"
		| "broadcast"
		| "tracking";
	readonly reason: "caller" | "shutdown";
}

export class OperationCancelledError extends ReliabilityError {
	constructor(readonly details: CancelledOperation) {
		super("OperationCancelledError", "OPERATION_CANCELLED", "cancelled", "Operation was cancelled");
	}
}

export interface DeadlineExceeded {
	readonly operationId?: string;
	readonly stage: string;
	readonly deadlineMs: number;
	/** Set when an admission wait expired while every eligible wallet was paused. */
	readonly pausedReason?: PausedWallet["reason"];
}

export class DeadlineExceededError extends ReliabilityError {
	constructor(readonly details: DeadlineExceeded) {
		super("DeadlineExceededError", "DEADLINE_EXCEEDED", "deadline", "Operation deadline exceeded");
	}
}

export class ConfigurationFrozenError extends ReliabilityError {
	constructor(readonly details: { readonly field: string }) {
		super(
			"ConfigurationFrozenError",
			"CONFIGURATION_FROZEN",
			"validation",
			"Configuration is frozen after initialization",
		);
	}
}

export interface InvalidTransaction {
	readonly field: string;
	readonly reason: "missing" | "invalid" | "unsupported" | "mismatch" | "superseded";
	readonly cause?: SanitizedCause;
}

export class InvalidTransactionError extends ReliabilityError {
	constructor(readonly details: InvalidTransaction) {
		super(
			"InvalidTransactionError",
			"INVALID_TRANSACTION",
			"validation",
			"Transaction failed validation",
			details.cause,
		);
	}
}
