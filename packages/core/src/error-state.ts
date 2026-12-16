import { ReliabilityError } from "./error-base.js";
import type { CapacityLimit } from "./error-classes.js";
import type { LifecycleState, SubmissionRef } from "./lifecycle-types.js";

export class QueueCapacityError extends ReliabilityError {
	constructor(readonly details: CapacityLimit) {
		super("QueueCapacityError", "QUEUE_CAPACITY", "capacity", "Submission queue is full");
	}
}
export interface InvalidLifecycle {
	readonly state: LifecycleState;
	readonly action: "init" | "send" | "register" | "track";
}

export interface DuplicateOperation {
	readonly operationId: string;
	readonly ref?: SubmissionRef;
}
export class DuplicateOperationError extends ReliabilityError {
	readonly ref?: SubmissionRef;
	constructor(readonly details: DuplicateOperation) {
		super(
			"DuplicateOperationError",
			"DUPLICATE_OPERATION",
			"state",
			"Operation ID is already retained",
		);
		this.ref = details.ref;
	}
}
export class LifecycleStateError extends ReliabilityError {
	constructor(readonly details: InvalidLifecycle) {
		super(
			"LifecycleStateError",
			"LIFECYCLE_STATE",
			"state",
			"Operation is unavailable in this lifecycle state",
		);
	}
}
export interface ReplacementLimit {
	readonly operationId: string;
	readonly reason: "count" | "absolute-cap" | "policy";
}
export class ReplacementLimitError extends ReliabilityError {
	constructor(readonly details: ReplacementLimit) {
		super(
			"ReplacementLimitError",
			"REPLACEMENT_LIMIT",
			"preparation",
			"Replacement exceeds configured limits",
		);
	}
}

export interface UninitializedWallet {
	readonly chainId: number;
	readonly address: string;
}
export class WalletNotInitializedError extends ReliabilityError {
	constructor(readonly details: UninitializedWallet) {
		super(
			"WalletNotInitializedError",
			"WALLET_NOT_INITIALIZED",
			"state",
			"Wallet nonce state has not been initialized",
		);
	}
}
