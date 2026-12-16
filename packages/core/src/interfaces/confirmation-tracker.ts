import type { Hash } from "viem";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	SubmissionRef,
} from "../lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";
import type { Clock } from "./clock.js";
import type { RpcExecutor } from "./rpc-executor.js";

export interface TrackOperation {
	readonly ref: SubmissionRef;
	readonly revision: number;
	readonly trackingDeadlineMs: number;
	readonly expired: boolean;
	readonly inclusion?: InternalInclusionEvidence;
}
export interface UntrackOperation {
	readonly operationId: string;
}
export interface ObservationIdentity {
	readonly operationId: string;
	readonly expectedRevision: number;
}
export type ConfirmationObservation = ObservationIdentity &
	(
		| {
				readonly kind: "included";
				readonly hash: Hash;
				readonly evidence: InternalInclusionEvidence;
		  }
		| { readonly kind: "final"; readonly hash: Hash; readonly evidence: InternalFinalityEvidence }
		| {
				readonly kind: "reorg";
				readonly hash: Hash;
				readonly previous: InternalInclusionEvidence;
				readonly current?: InternalInclusionEvidence;
		  }
		| { readonly kind: "expired"; readonly ref: SubmissionRef }
	);
export interface ConfirmationTrackerDiagnostic {
	readonly operationId: string;
	readonly error: unknown;
}
export interface ConfirmationTrackerOptions {
	readonly rpc: RpcExecutor;
	readonly clock: Clock;
	readonly confirmations: number;
	readonly pollIntervalMs: number;
	readonly maxReadConcurrency: number;
	readonly readTimeoutMs: number;
	readonly onDiagnostic?: (diagnostic: ConfirmationTrackerDiagnostic) => void | Promise<void>;
	readonly onObservation: (observation: ConfirmationObservation) => Promise<void>;
}
export interface ConfirmationTracker {
	start(): void;
	/** Upsert family/revision, preserving deadline; expired families remain watched. docs/design/reliability.md §0 A3. */
	track(input: TrackOperation): void;
	untrack(input: UntrackOperation): void;
	/** Abort and join sweeps, with no finality shortcut. docs/design/reliability.md §6. */
	stop(input: OperationControl): Promise<void>;
}
