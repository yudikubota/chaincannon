import type { ChainInfo, ErrorBreakdown, ResultSummary } from "../types.js";
import type { MetricsCollector } from "./collector.js";

export interface Counters {
	operations: number;
	submitted: number;
	confirmed: number;
	reverted: number;
	failed: number;
	dropped: number;
	unresolved: number;
	signedAttempts: number;
	walletsUsed?: number;
	firstSubmitAt: number;
	lastSubmitAt: number;
	firstBlockTimestamp: number;
	lastBlockTimestamp: number;
	errors?: ErrorBreakdown;
}

export function buildResultSummary(
	collector: MetricsCollector,
	counters: Counters,
	chainInfo: ChainInfo | null,
	duration: number,
	errors?: ErrorBreakdown,
): ResultSummary {
	const snap = collector.snapshot();

	// Use the actual submission window (first→last submit) for TPS when available
	const sendingWindow =
		counters.firstSubmitAt > 0 && counters.lastSubmitAt > counters.firstSubmitAt
			? (counters.lastSubmitAt - counters.firstSubmitAt) / 1000
			: duration;
	const tpsDuration = sendingWindow > 0 ? sendingWindow : duration;

	const submissionTps = tpsDuration > 0 ? counters.submitted / tpsDuration : 0;

	let settlementWindow = 0;
	if (counters.firstBlockTimestamp > 0) {
		settlementWindow = counters.lastBlockTimestamp - counters.firstBlockTimestamp;
		if (chainInfo && chainInfo.blockTime > 0) {
			settlementWindow += chainInfo.blockTime;
		} else if (settlementWindow === 0) {
			settlementWindow = 1;
		}
	}
	const settlementTps = settlementWindow > 0 ? counters.confirmed / settlementWindow : 0;

	const endToEndTps = duration > 0 ? counters.confirmed / duration : 0;

	let theoreticalTps = 0;
	if (chainInfo && snap.gasUsed.count > 0 && snap.gasUsed.avg > 0 && chainInfo.blockTime > 0) {
		theoreticalTps = Number(chainInfo.blockGasLimit) / snap.gasUsed.avg / chainInfo.blockTime;
	}

	const efficiency = theoreticalTps > 0 ? endToEndTps / theoreticalTps : 0;

	return {
		totalOperations: counters.operations,
		totalSubmitted: counters.submitted,
		totalConfirmed: counters.confirmed,
		totalReverted: counters.reverted,
		totalFailed: counters.failed,
		totalDropped: counters.dropped,
		totalUnresolved: counters.unresolved,
		totalSignedAttempts: counters.signedAttempts,
		submissionTps,
		settlementTps,
		endToEndTps,
		theoreticalTps,
		efficiency,
		submissionLatency: snap.submissionLatency,
		inclusionLatency: snap.inclusionLatency,
		finalityLatency: snap.finalityLatency,
		endToEndLatency: snap.endToEndLatency,
		gasUsed: snap.gasUsed,
		gasPrice: snap.gasPrice,
		errors: errors ?? counters.errors ?? {},
		walletsUsed: counters.walletsUsed ?? 0,
	};
}
