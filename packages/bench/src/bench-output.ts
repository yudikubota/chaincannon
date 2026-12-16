import { performance } from "node:perf_hooks";
import { analyze, analyzeFormatted } from "./chaincannon-analyze.js";
import { buildSnapshot } from "./metrics/snapshot.js";
import { buildReportData, type ReportData } from "./report.js";
import type { RunState } from "./run-ledger.js";
import type { TheoreticalAnalysis } from "./theoretical.js";
import type { FireOptions, ProgressSnapshot } from "./types.js";

export function reportForRun(run?: RunState): ReportData | null {
	if (!run?.result) return null;
	return buildReportData(
		run.result,
		run.blockTracker.getAll(),
		analyzeForRun(run),
		[...run.history.values()],
		{
			historyLimit: run.historyLimit,
			historyTotal: run.historyTotal,
			historyTruncated: run.historyTruncated,
		},
	);
}

export function analyzeForRun(
	run?: RunState,
	options?: { avgGasPerTx?: number; utilizationTarget?: number },
): TheoreticalAnalysis | null {
	if (!run) return null;
	return analyze(
		{
			chainInfo: run.chain,
			blockTracker: run.blockTracker,
			collector: run.collector,
			counters: run.counters,
			startedAt: run.startedAt,
			duration: run.result?.duration,
		},
		options,
	);
}

export function analyzeFormattedForRun(
	run?: RunState,
	options?: { avgGasPerTx?: number; utilizationTarget?: number },
): string {
	if (!run) return "No chain info available. Call fire() first.";
	return analyzeFormatted(
		{
			chainInfo: run.chain,
			blockTracker: run.blockTracker,
			collector: run.collector,
			counters: run.counters,
			startedAt: run.startedAt,
			duration: run.result?.duration,
		},
		options,
	);
}

export function startProgress(
	run: RunState,
	options: FireOptions,
	observers: Set<(snapshot: ProgressSnapshot) => void | Promise<void>>,
	interval: number,
): ReturnType<typeof setInterval> {
	return setInterval(() => {
		const phaseIndex = Math.min(run.phases.length, (options.phases?.length ?? 1) - 1);
		const phase = options.phases?.[phaseIndex];
		const snapshot = buildSnapshot(
			run.collector,
			run.counters,
			(performance.now() - run.startedAt) / 1000,
			{ peak: run.submissionTasks.size },
			phaseIndex,
			phase?.rate ?? options.rate ?? 10,
			run.errors,
			phase?.name,
		);
		for (const observer of observers) {
			try {
				void Promise.resolve(observer(snapshot)).catch(() => {});
			} catch {
				// Progress observers do not control the producer.
			}
		}
	}, interval);
}
