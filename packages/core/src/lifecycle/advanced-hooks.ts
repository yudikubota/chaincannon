import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedIncludedEvent as IncludedEvent,
	AdvancedReplacementEvent as ReplacementEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "../advanced-lifecycle-events.js";
import type { SubmissionFailedError, SubmissionUnknownError } from "../error-classes.js";
import type { CloseContext, LifecycleHooks } from "../interfaces/lifecycle-hooks.js";

/** Protected extension hooks used by bench; the root facade does not inherit them. */
export abstract class AdvancedHooks {
	protected onTxSubmitted(_entry: TransactionLogEntry, _latency: number): void | Promise<void> {}
	protected onTxConfirmed(
		_entry: TransactionLogEntry,
		_event: FinalReceiptEvent,
	): void | Promise<void> {}
	protected onTxReverted(
		_entry: TransactionLogEntry,
		_event: FinalReceiptEvent,
	): void | Promise<void> {}
	protected onTxFailed(
		_entry: TransactionLogEntry,
		_failure: SubmissionFailedError,
	): void | Promise<void> {}
	protected onTxDropped(
		_entry: TransactionLogEntry,
		_failure: SubmissionUnknownError,
	): void | Promise<void> {}
	protected onTxIncluded(
		_entry: TransactionLogEntry,
		_event: IncludedEvent,
	): void | Promise<void> {}
	protected onTxReplaced(
		_entry: TransactionLogEntry,
		_event: ReplacementEvent,
	): void | Promise<void> {}
	protected onTxUncertain(
		_entry: TransactionLogEntry,
		_failure: SubmissionUnknownError,
	): void | Promise<void> {}
	protected async onClosing(_context: CloseContext): Promise<void> {}
	protected lifecycleHooks(): LifecycleHooks {
		return {
			onTxSubmitted: (...args) => this.onTxSubmitted(...args),
			onTxConfirmed: (...args) => this.onTxConfirmed(...args),
			onTxReverted: (...args) => this.onTxReverted(...args),
			onTxFailed: (...args) => this.onTxFailed(...args),
			onTxDropped: (...args) => this.onTxDropped(...args),
			onTxIncluded: (...args) => this.onTxIncluded(...args),
			onTxReplaced: (...args) => this.onTxReplaced(...args),
			onTxUncertain: (...args) => this.onTxUncertain(...args),
			onClosing: (context) => this.onClosing(context),
		};
	}
}
