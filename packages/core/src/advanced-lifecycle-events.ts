import type {
	EventIdentity,
	FinalReceiptEvent,
	IncludedEvent,
	LifecycleEventMap,
	ReplacementEvent,
	SubmissionFailedEvent,
	SubmittedEvent,
	TransactionLogEntry,
	UnknownSubmissionEvent,
} from "./lifecycle-events.js";

export interface AdvancedTransactionLogEntry extends TransactionLogEntry {
	readonly runId?: string;
}
export interface AdvancedEventIdentity extends EventIdentity {
	readonly runId?: string;
}
export interface AdvancedSubmittedEvent extends SubmittedEvent {
	readonly runId?: string;
}
export interface AdvancedIncludedEvent extends IncludedEvent {
	readonly runId?: string;
}
export interface AdvancedFinalReceiptEvent extends FinalReceiptEvent {
	readonly runId?: string;
}
export interface AdvancedReplacementEvent extends ReplacementEvent {
	readonly runId?: string;
}
export interface AdvancedSubmissionFailedEvent extends SubmissionFailedEvent {
	readonly entry: AdvancedTransactionLogEntry;
}
export interface AdvancedUnknownSubmissionEvent extends UnknownSubmissionEvent {
	readonly entry: AdvancedTransactionLogEntry;
}
export interface AdvancedLifecycleEventMap extends LifecycleEventMap {
	readonly submitted: AdvancedSubmittedEvent;
	readonly included: AdvancedIncludedEvent;
	readonly confirmed: AdvancedFinalReceiptEvent;
	readonly reverted: AdvancedFinalReceiptEvent;
	readonly replaced: AdvancedReplacementEvent;
	readonly submissionFailed: AdvancedSubmissionFailedEvent;
	readonly uncertain: AdvancedUnknownSubmissionEvent;
	readonly dropped: AdvancedUnknownSubmissionEvent;
}
export type AdvancedLifecycleObserver<K extends keyof AdvancedLifecycleEventMap> = (
	event: AdvancedLifecycleEventMap[K],
) => void | Promise<void>;
