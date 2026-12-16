import { performance } from "node:perf_hooks";
import type { FailureCategory } from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedIncludedEvent as IncludedEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";
import { BlockTracker } from "./block-tracker.js";
import type { Counters } from "./metrics/aggregator.js";
import { MetricsCollector } from "./metrics/collector.js";
import { type ReportTransactionEntry, sanitizeReportTransactionEntry } from "./report.js";
import type { ChainInfo, ErrorBreakdown, PhaseResult, Result } from "./types.js";

type Outcome = ReportTransactionEntry["outcome"];

export interface RunState {
	readonly id: string;
	readonly producer: AbortController;
	readonly submissions: AbortController;
	readonly counters: Counters;
	readonly errors: ErrorBreakdown;
	readonly history: Map<string, ReportTransactionEntry>;
	readonly active: Map<string, Outcome>;
	readonly accepted: Set<string>;
	readonly activeAttemptCounts: Map<string, number>;
	readonly wallets: Set<string>;
	readonly collector: MetricsCollector;
	readonly blockTracker: BlockTracker;
	readonly chain: ChainInfo;
	readonly refs: Map<string, import("@chaincannon/core").SubmissionRef>;
	readonly submissionTasks: Set<Promise<void>>;
	readonly startedAt: number;
	readonly historyLimit: number;
	readonly historySink?: (entry: ReportTransactionEntry) => void | Promise<void>;
	phases: PhaseResult[];
	activeEndedAt: number;
	historyTotal: number;
	historyTruncated: number;
	result?: Result;
	progressTimer?: ReturnType<typeof setInterval>;
}

export function createRun(
	id: string,
	chainId: number,
	historyLimit: number,
	historySink?: RunState["historySink"],
): RunState {
	return {
		id,
		producer: new AbortController(),
		submissions: new AbortController(),
		counters: {
			operations: 0,
			submitted: 0,
			confirmed: 0,
			reverted: 0,
			failed: 0,
			dropped: 0,
			unresolved: 0,
			signedAttempts: 0,
			firstSubmitAt: 0,
			lastSubmitAt: 0,
			firstBlockTimestamp: 0,
			lastBlockTimestamp: 0,
		},
		errors: {},
		history: new Map(),
		active: new Map(),
		accepted: new Set(),
		activeAttemptCounts: new Map(),
		wallets: new Set(),
		collector: new MetricsCollector(),
		blockTracker: new BlockTracker(historyLimit),
		chain: { chainId, blockGasLimit: 0n, blockTime: 0, gasPrice: 0n },
		refs: new Map(),
		submissionTasks: new Set(),
		startedAt: performance.now(),
		historyLimit,
		historySink,
		phases: [],
		activeEndedAt: 0,
		historyTotal: 0,
		historyTruncated: 0,
	};
}

export function registerOperation(run: RunState, operationId: string): void {
	if (run.active.has(operationId) || run.history.has(operationId)) return;
	run.active.set(operationId, "unresolved");
	run.activeAttemptCounts.set(operationId, 0);
	run.counters.operations++;
	run.counters.unresolved++;
	run.historyTotal = run.counters.operations;
}

export function failOperation(run: RunState, operationId: string, category: FailureCategory): void {
	const previous = run.active.get(operationId);
	if (!previous || isFinal(previous)) return;
	adjustOutcome(run, previous, "failed", category);
	run.active.set(operationId, "failed");
}

export interface OutcomeUpdate {
	readonly entry: TransactionLogEntry;
	readonly outcome: Outcome;
	readonly finality?: FinalReceiptEvent;
	readonly included?: IncludedEvent;
	readonly failureCategory?: FailureCategory;
}

export function updateOutcome(run: RunState, update: OutcomeUpdate): boolean {
	const { entry, outcome } = update;
	const previous = run.active.get(entry.operationId) ?? run.history.get(entry.operationId)?.outcome;
	if (!previous) registerOperation(run, entry.operationId);
	const prior = previous ?? "unresolved";
	const existing = run.history.get(entry.operationId);
	if (isFinal(prior) && prior === outcome && existing?.entry.revision === entry.revision)
		return false;
	if (isFinal(prior) && prior !== outcome) return false;
	const next = sanitizeReportTransactionEntry({
		entry,
		outcome,
		finality: update.finality ?? existing?.finality,
		included: update.included ?? existing?.included,
		failureCategory: update.failureCategory ?? existing?.failureCategory,
	});
	if (prior !== outcome) adjustOutcome(run, prior, outcome, next.failureCategory);
	if (
		!isFinal(prior) &&
		!run.accepted.has(entry.operationId) &&
		(outcome === "submitted" || outcome === "confirmed" || outcome === "reverted")
	) {
		run.counters.submitted++;
		run.accepted.add(entry.operationId);
	}
	if (outcome === "submitted" && prior !== "submitted") {
		const now = performance.now();
		if (run.counters.firstSubmitAt === 0) run.counters.firstSubmitAt = now;
		run.counters.lastSubmitAt = now;
	}
	run.wallets.add(entry.wallet.address.toLowerCase());
	const previousAttempts =
		run.activeAttemptCounts.get(entry.operationId) ?? existing?.entry.attempts.length ?? 0;
	run.counters.signedAttempts += Math.max(0, entry.attempts.length - previousAttempts);
	if (update.finality) updateBlockWindow(run, update.finality);
	if (isFinal(outcome)) {
		run.active.delete(entry.operationId);
		run.accepted.delete(entry.operationId);
		run.activeAttemptCounts.delete(entry.operationId);
	} else {
		run.active.set(entry.operationId, outcome);
		run.activeAttemptCounts.set(entry.operationId, entry.attempts.length);
	}
	retainHistory(run, next);
	return prior !== outcome;
}

function adjustOutcome(
	run: RunState,
	previous: Outcome,
	next: Outcome,
	category?: FailureCategory,
): void {
	if (previous === "dropped") run.counters.dropped--;
	if (previous === "failed") run.counters.failed--;
	if (previous === "confirmed") run.counters.confirmed--;
	if (previous === "reverted") run.counters.reverted--;
	if (isFinal(previous)) run.counters.unresolved++;
	if (next === "confirmed") run.counters.confirmed++;
	if (next === "reverted") run.counters.reverted++;
	if (next === "failed") run.counters.failed++;
	if (next === "dropped") run.counters.dropped++;
	if (isFinal(next)) run.counters.unresolved--;
	if (next === "failed" && category) run.errors[category] = (run.errors[category] ?? 0) + 1;
}

function isFinal(outcome: Outcome): boolean {
	return outcome === "confirmed" || outcome === "reverted" || outcome === "failed";
}

function updateBlockWindow(run: RunState, event: FinalReceiptEvent): void {
	const timestamp = event.finality.blockTimestampSeconds;
	if (run.counters.firstBlockTimestamp === 0) run.counters.firstBlockTimestamp = timestamp;
	run.counters.lastBlockTimestamp = Math.max(run.counters.lastBlockTimestamp, timestamp);
}

function retainHistory(run: RunState, next: ReportTransactionEntry): void {
	const key = next.entry.operationId;
	run.history.delete(key);
	if (run.historyLimit > 0) run.history.set(key, next);
	while (run.history.size > run.historyLimit) {
		const oldest = run.history.keys().next().value;
		if (!oldest) break;
		run.history.delete(oldest);
	}
	run.historyTruncated = Math.max(0, run.historyTotal - run.history.size);
	try {
		void Promise.resolve(run.historySink?.(next)).catch(() => {});
	} catch {
		// The optional streaming sink cannot interrupt the transaction pipeline.
	}
}
