import type { ErrorBreakdown, ProgressSnapshot } from "../types.js";
import { type MetricsCollector, toPercentiles } from "./collector.js";

export interface SnapshotCounters {
	operations?: number;
	submitted: number;
	confirmed: number;
	failed: number;
	reverted: number;
	dropped: number;
	unresolved?: number;
	errors?: ErrorBreakdown;
}

export interface InFlightTracker {
	peak: number;
}

export function buildSnapshot(
	collector: MetricsCollector,
	counters: SnapshotCounters,
	elapsed: number,
	inFlight: InFlightTracker,
	currentPhase: number,
	targetRate: number,
	errors?: ErrorBreakdown,
	currentPhaseName?: string,
): ProgressSnapshot {
	const currentTps = elapsed > 0 ? counters.confirmed / elapsed : 0;

	return {
		elapsed,
		currentPhase,
		currentPhaseName,
		targetRate,
		operations: counters.operations ?? counters.submitted + counters.failed,
		submitted: counters.submitted,
		confirmed: counters.confirmed,
		failed: counters.failed,
		reverted: counters.reverted,
		dropped: counters.dropped,
		unresolved: counters.unresolved ?? 0,
		inFlight: Math.max(
			0,
			counters.submitted - counters.confirmed - counters.reverted - counters.dropped,
		),
		inFlightPeak: inFlight.peak,
		currentTps,
		submissionLatency: toPercentiles(collector.submissionLatency),
		inclusionLatency: toPercentiles(collector.inclusionLatency),
		finalityLatency: toPercentiles(collector.finalityLatency),
		endToEndLatency: toPercentiles(collector.endToEndLatency),
		gasUsed: toPercentiles(collector.gasUsed),
		errors: errors ?? counters.errors ?? {},
	};
}
