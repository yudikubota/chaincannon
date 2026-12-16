import { randomUUID } from "node:crypto";
import {
	type ChainCannonPlugin,
	type CloseOptions,
	type CloseResult,
	ConfigurationFrozenError,
	type FailureCategory,
	type SubmissionFailedError,
	type SubmissionUnknownError,
} from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedIncludedEvent as IncludedEvent,
	AdvancedLifecycleEventMap as LifecycleEventMap,
	AdvancedLifecycleObserver as LifecycleObserver,
	AdvancedReplacementEvent as ReplacementEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";
import { AdvancedChainCannon } from "@chaincannon/core/advanced";
import { executeBenchRun } from "./bench-execution.js";
import { recordFinalOutcome } from "./bench-final-outcome.js";
import { analyzeFormattedForRun, analyzeForRun, reportForRun } from "./bench-output.js";
import type { BlockStats } from "./block-tracker.js";
import { BenchNoRunError, BenchRunActiveError } from "./errors.js";
import { buildResultSummary } from "./metrics/aggregator.js";
import type { BenchPlugin } from "./plugins/bench-plugin.js";
import { type ReportData, saveReport } from "./report.js";
import { formatReport } from "./report-formatter.js";
import { createRun, type RunState, updateOutcome } from "./run-ledger.js";
import type { TheoreticalAnalysis } from "./theoretical.js";
import {
	type ChainCannonBenchConfig,
	DEFAULT_BENCH_HISTORY_LIMIT,
	type FireOptions,
	type ProgressSnapshot,
	type Result,
} from "./types.js";
import { validateBenchConfig, validateFireOptions } from "./validator.js";

export class ChainCannonBench extends AdvancedChainCannon {
	private readonly benchConfig: ChainCannonBenchConfig;
	private readonly runs = new Map<string, RunState>();
	private readonly progressObservers = new Set<
		(snapshot: ProgressSnapshot) => void | Promise<void>
	>();
	private readonly benchCleanups: Array<() => void | Promise<void>> = [];
	private activeRun?: RunState;
	private lastRun?: RunState;
	private activeFire?: Promise<Result>;

	constructor(config: ChainCannonBenchConfig) {
		super(config);
		validateBenchConfig(config);
		this.benchConfig = config;
	}

	on(event: "progress", observer: (snapshot: ProgressSnapshot) => void | Promise<void>): this;
	on<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
	override on(
		event: keyof LifecycleEventMap | "progress",
		observer:
			| LifecycleObserver<keyof LifecycleEventMap>
			| ((snapshot: ProgressSnapshot) => void | Promise<void>),
	): this {
		if (event === "progress") {
			this.progressObservers.add(observer as (snapshot: ProgressSnapshot) => void | Promise<void>);
			return this;
		}
		return super.on(event, observer as LifecycleObserver<typeof event>);
	}

	off(event: "progress", observer: (snapshot: ProgressSnapshot) => void | Promise<void>): this;
	off<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
	override off(
		event: keyof LifecycleEventMap | "progress",
		observer:
			| LifecycleObserver<keyof LifecycleEventMap>
			| ((snapshot: ProgressSnapshot) => void | Promise<void>),
	): this {
		if (event === "progress") {
			this.progressObservers.delete(
				observer as (snapshot: ProgressSnapshot) => void | Promise<void>,
			);
			return this;
		}
		return super.off(event, observer as LifecycleObserver<typeof event>);
	}

	override use<T>(plugin: ChainCannonPlugin<T> | BenchPlugin<T>, options?: T): this {
		if (typeof plugin === "function") return super.use(plugin, options);
		if (this.state !== "new") throw new ConfigurationFrozenError({ field: "benchPlugin" });
		const cleanup = plugin.setup(
			{
				observeProgress: (observer) => {
					this.progressObservers.add(observer);
					return () => this.progressObservers.delete(observer);
				},
			},
			options,
		);
		if (cleanup) this.benchCleanups.push(cleanup);
		return this;
	}

	fire(options: FireOptions): Promise<Result> {
		validateFireOptions(options);
		if (this.activeFire) return Promise.reject(new BenchRunActiveError());
		const run = createRun(
			randomUUID(),
			this.benchConfig.chainId,
			this.benchConfig.historyLimit ?? DEFAULT_BENCH_HISTORY_LIMIT,
			this.benchConfig.historySink,
		);
		this.runs.set(run.id, run);
		this.activeRun = run;
		this.lastRun = run;
		const task = executeBenchRun({
			cannon: this,
			config: this.benchConfig,
			run,
			options,
			observers: this.progressObservers,
			saveReport: () => this.saveReport(),
		});
		this.activeFire = task;
		void task.then(
			() => this.clearActive(run),
			() => this.clearActive(run),
		);
		return task;
	}

	stop(): Promise<Result> {
		this.activeRun?.producer.abort();
		if (this.activeFire) return this.activeFire;
		if (this.lastRun?.result) return Promise.resolve(this.lastRun.result);
		return Promise.reject(new BenchNoRunError());
	}

	override close(options: CloseOptions = {}): Promise<CloseResult> {
		this.activeRun?.producer.abort();
		this.activeRun?.submissions.abort();
		return super.close({ mode: this.activeRun ? "cancel" : "drain", ...options });
	}

	protected override async onClosing(): Promise<void> {
		const run = this.activeRun;
		if (run?.progressTimer) clearInterval(run.progressTimer);
		if (run) run.progressTimer = undefined;
		await Promise.all(this.benchCleanups.map((cleanup) => cleanup()));
	}

	protected override onTxSubmitted(entry: TransactionLogEntry, latencyMs: number): void {
		const run = this.runFor(entry);
		if (!run) return;
		const changed = updateOutcome(run, { entry, outcome: "submitted" });
		if (changed) run.collector.recordSubmission(latencyMs);
		this.refresh(run);
	}

	protected override onTxConfirmed(entry: TransactionLogEntry, event: FinalReceiptEvent): void {
		this.finalizeEntry(entry, event, "confirmed");
	}

	protected override onTxReverted(entry: TransactionLogEntry, event: FinalReceiptEvent): void {
		this.finalizeEntry(entry, event, "reverted");
	}

	protected override onTxFailed(entry: TransactionLogEntry, failure: SubmissionFailedError): void {
		const run = this.runFor(entry);
		if (!run) return;
		run.refs.delete(entry.operationId);
		updateOutcome(run, {
			entry,
			outcome: "failed",
			failureCategory: failure.category as FailureCategory,
		});
		this.refresh(run);
	}

	protected override onTxDropped(
		entry: TransactionLogEntry,
		_failure: SubmissionUnknownError,
	): void {
		const run = this.runFor(entry);
		if (!run) return;
		updateOutcome(run, { entry, outcome: "dropped" });
		this.refresh(run);
	}

	protected override onTxUncertain(
		entry: TransactionLogEntry,
		_failure: SubmissionUnknownError,
	): void {
		const run = this.runFor(entry);
		if (!run) return;
		updateOutcome(run, { entry, outcome: "unresolved" });
		this.refresh(run);
	}

	protected override onTxIncluded(entry: TransactionLogEntry, event: IncludedEvent): void {
		const run = this.runFor(entry);
		if (!run) return;
		const outcome =
			run.active.get(entry.operationId) ?? run.history.get(entry.operationId)?.outcome;
		updateOutcome(run, { entry, outcome: outcome ?? "submitted", included: event });
		run.blockTracker.record(
			event.inclusion.receipt.blockNumber,
			event.inclusion.blockTimestampSeconds,
			event.hash,
			event.inclusion.receipt.gasUsed,
			entry.operationId,
		);
		this.refresh(run);
	}

	protected override onTxReplaced(entry: TransactionLogEntry, _event: ReplacementEvent): void {
		const run = this.runFor(entry);
		if (!run) return;
		const outcome =
			run.active.get(entry.operationId) ?? run.history.get(entry.operationId)?.outcome;
		updateOutcome(run, { entry, outcome: outcome ?? "unresolved" });
		this.refresh(run);
	}

	private finalizeEntry(
		entry: TransactionLogEntry,
		event: FinalReceiptEvent,
		outcome: "confirmed" | "reverted",
	): void {
		const run = this.runFor(entry);
		if (!run) return;
		run.refs.delete(entry.operationId);
		recordFinalOutcome(run, entry, event, outcome);
		this.refresh(run);
	}

	private runFor(entry: TransactionLogEntry): RunState | undefined {
		return entry.runId ? this.runs.get(entry.runId) : undefined;
	}

	private refresh(run: RunState): void {
		if (!run.result) return;
		run.result.summary = buildResultSummary(
			run.collector,
			{ ...run.counters, walletsUsed: run.wallets.size },
			run.chain,
			run.result.duration,
			run.errors,
		);
		run.result.chain = { ...run.chain };
	}

	private clearActive(run: RunState): void {
		if (this.activeRun !== run) return;
		this.activeRun = undefined;
		this.activeFire = undefined;
		for (const [id, previous] of this.runs) {
			if (id !== run.id && previous.active.size === 0) this.runs.delete(id);
		}
	}

	getTransactionLog(): TransactionLogEntry[] {
		return [...(this.lastRun?.history.values() ?? [])].map((row) => row.entry);
	}
	report(): ReportData | null {
		return reportForRun(this.lastRun);
	}
	printReport(): string {
		const data = this.report();
		return data ? formatReport(data) : "No results available. Run fire() first.";
	}

	async saveReport(filePath?: string): Promise<string | null> {
		const data = this.report();
		const path = filePath ?? this.benchConfig.reportPath;
		if (!data || !path) return null;
		await saveReport(data, path);
		return path;
	}

	getBlockStats(): BlockStats[] {
		return this.lastRun?.blockTracker.getAll() ?? [];
	}

	formatBlockHistogram(): string {
		return this.lastRun?.blockTracker.formatHistogram() ?? "No blocks recorded.";
	}
	analyze(options?: {
		avgGasPerTx?: number;
		utilizationTarget?: number;
	}): TheoreticalAnalysis | null {
		return analyzeForRun(this.lastRun, options);
	}

	analyzeFormatted(options?: { avgGasPerTx?: number; utilizationTarget?: number }): string {
		return analyzeFormattedForRun(this.lastRun, options);
	}
}
