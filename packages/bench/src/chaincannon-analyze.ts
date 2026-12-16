import { performance } from "node:perf_hooks";
import type { BlockTracker } from "./block-tracker.js";
import type { MetricsCollector } from "./metrics/collector.js";
import {
	analyzeTheoreticalMax,
	formatTheoreticalReport,
	type TheoreticalAnalysis,
} from "./theoretical.js";
import type { ChainInfo } from "./types.js";

// ─── Theoretical Analysis ─────────────────────────────────────

export interface AnalyzeParams {
	chainInfo: ChainInfo | null;
	blockTracker: BlockTracker;
	collector: MetricsCollector;
	counters: { submitted: number; confirmed: number };
	startedAt: number;
	duration?: number;
}

export function analyze(
	params: AnalyzeParams,
	options?: { avgGasPerTx?: number; utilizationTarget?: number },
): TheoreticalAnalysis | null {
	if (!params.chainInfo) return null;

	const blocks = params.blockTracker.getAll();
	let measuredBlockTime = params.chainInfo.blockTime;

	if (blocks.length >= 2) {
		const timestamps = blocks.map((b) => b.timestamp);
		const intervals: number[] = [];
		for (let i = 1; i < timestamps.length; i++) {
			intervals.push((timestamps[i] as number) - (timestamps[i - 1] as number));
		}
		measuredBlockTime = intervals.reduce((a, b) => a + b, 0) / intervals.length;
	}

	const gasUsed = params.collector.snapshot().gasUsed;
	if (options?.avgGasPerTx) {
		gasUsed.avg = options.avgGasPerTx;
		gasUsed.count = 1;
	}

	const duration = params.duration ?? (performance.now() - params.startedAt) / 1000;

	const endToEndTps =
		params.counters.submitted > 0 && duration > 0 ? params.counters.confirmed / duration : 0;

	const endToEndPerHour = endToEndTps * 3600;
	const endToEndPerDay = endToEndPerHour * 24;

	return analyzeTheoreticalMax(
		{ ...params.chainInfo, blockTime: measuredBlockTime },
		gasUsed,
		endToEndTps,
		endToEndPerHour,
		endToEndPerDay,
		options?.utilizationTarget ?? 0.6,
	);
}

export function analyzeFormatted(
	params: AnalyzeParams,
	options?: { avgGasPerTx?: number; utilizationTarget?: number },
): string {
	const analysis = analyze(params, options);
	if (!analysis) return "No chain info available. Call init() first.";
	return formatTheoreticalReport(analysis);
}
