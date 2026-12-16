import type { Hash } from "viem";
import type { SubmissionFailedError, SubmissionUnknownError } from "./error-classes.js";
import type {
	EndpointIdentity,
	OperationPhase,
	ResolvedFees,
	SanitizedCause,
	SubmissionRef,
	WalletIdentity,
} from "./lifecycle-types.js";
import type {
	FinalityEvidence,
	InclusionEvidence,
	OperationTiming,
} from "./public-lifecycle-types.js";

export interface AttemptMetadata {
	readonly hash: Hash;
	readonly fees: ResolvedFees;
	readonly createdAtEpochMs: number;
	readonly state: "signed" | "ambiguous" | "accepted" | "included" | "replaced" | "final";
	readonly endpoint?: EndpointIdentity;
}
/** Routine hooks/logs omit signed bytes; recovery exports are explicit. docs/design/reliability.md §1. */
export interface TransactionLogEntry {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly revision: number;
	readonly phase: OperationPhase;
	readonly ref?: SubmissionRef;
	readonly attempts: readonly AttemptMetadata[];
	/** Transport call attempts, including retries of identical signed bytes; excludes exposure-only commits. */
	readonly broadcastInvocationCount: number;
	readonly createdAtEpochMs: number;
	readonly updatedAtEpochMs: number;
	readonly firstBroadcastAtEpochMs?: number;
	readonly timing: OperationTiming;
}
export interface EventIdentity {
	readonly operationId: string;
	readonly revision: number;
	readonly ref: SubmissionRef;
	readonly hash: Hash;
	readonly late: boolean;
}
export interface SubmittedEvent extends EventIdentity {
	readonly broadcastInvocationCount: number;
	readonly endpoint: EndpointIdentity;
	readonly submitLatencyMs: number;
}
export interface IncludedEvent extends EventIdentity {
	readonly inclusion: InclusionEvidence;
}
export interface FinalReceiptEvent extends Omit<EventIdentity, "revision"> {
	/** Null for a read-only lookup of a reference absent from this instance. docs/design/reliability.md §0 A2. */
	readonly revision: number | null;
	readonly finality: FinalityEvidence;
	readonly latency: FinalReceiptLatency | null;
}
export interface FinalReceiptLatency {
	readonly submissionLatencyMs: number;
	/** First possible broadcast to first observed inclusion, using Clock.now(). */
	readonly inclusionLatencyMs: number;
	readonly finalityLatencyMs: number;
	readonly endToEndLatencyMs: number;
}
export interface ReplacementEvent extends EventIdentity {
	readonly previousHash: Hash;
	readonly reason: "fee-bump" | "sibling-finalized";
}
export interface SubmissionFailedEvent {
	readonly entry: TransactionLogEntry;
	readonly failure: SubmissionFailedError;
}
export interface UnknownSubmissionEvent {
	readonly entry: TransactionLogEntry;
	readonly failure: SubmissionUnknownError;
}
export interface DiagnosticEvent {
	readonly component: string;
	readonly operationId?: string;
	readonly reason?:
		| "replacement-limit"
		| "absolute-cap"
		| "predecessor-rejected"
		| "predecessor-accepted"
		| "funding-unknown-expired"
		| "funding-watch-failed";
	readonly cause: SanitizedCause;
}
export interface LifecycleEventMap {
	readonly submitted: SubmittedEvent;
	readonly included: IncludedEvent;
	readonly confirmed: FinalReceiptEvent;
	readonly reverted: FinalReceiptEvent;
	readonly replaced: ReplacementEvent;
	readonly submissionFailed: SubmissionFailedEvent;
	readonly uncertain: UnknownSubmissionEvent;
	readonly dropped: UnknownSubmissionEvent;
	readonly diagnostic: DiagnosticEvent;
}
export type LifecycleObserver<K extends keyof LifecycleEventMap> = (
	event: LifecycleEventMap[K],
) => void | Promise<void>;
