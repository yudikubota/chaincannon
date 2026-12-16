import type { ChainInfo, Percentiles } from "./types.js";

export interface TheoreticalAnalysis {
	/** Max transactions per block at 100% utilization */
	maxTxPerBlock: number;
	/** Max transactions per block at target utilization */
	effectiveTxPerBlock: number;
	/** Theoretical max TPS at target utilization */
	theoreticalTps: number;
	/** Theoretical max per hour */
	theoreticalPerHour: number;
	/** Theoretical max per day (24h) */
	theoreticalPerDay: number;
	/** Block utilization target (0-1) */
	utilizationTarget: number;
	/** Average gas per transaction (from measurement) */
	avgGasPerTx: number;
	/** Block gas limit */
	blockGasLimit: bigint;
	/** Block time in seconds */
	blockTime: number;
	/** End-to-End TPS (from measurement) */
	endToEndTps: number;
	/** End-to-End per hour */
	endToEndPerHour: number;
	/** End-to-End per day */
	endToEndPerDay: number;
	/** Efficiency ratio (end-to-end / theoretical) */
	efficiency: number;
	/** Estimated time to process N records at practical rate */
	estimateTimeForRecords: (records: number) => {
		seconds: number;
		minutes: number;
		hours: number;
		days: number;
		formatted: string;
	};
}

export function analyzeTheoreticalMax(
	chainInfo: ChainInfo,
	gasUsed: Percentiles,
	endToEndTps: number,
	endToEndPerHour: number,
	endToEndPerDay: number,
	utilizationTarget = 0.6,
): TheoreticalAnalysis {
	const avgGas = gasUsed.avg > 0 ? gasUsed.avg : 21000;
	const blockGasLimit = Number(chainInfo.blockGasLimit);
	const blockTime = chainInfo.blockTime > 0 ? chainInfo.blockTime : 2;

	const maxTxPerBlock = Math.floor(blockGasLimit / avgGas);
	const effectiveTxPerBlock = Math.floor(maxTxPerBlock * utilizationTarget);
	const blocksPerSecond = 1 / blockTime;
	const theoreticalTps = effectiveTxPerBlock * blocksPerSecond;
	const theoreticalPerHour = Math.floor(theoreticalTps * 3600);
	const theoreticalPerDay = theoreticalPerHour * 24;
	const efficiency = theoreticalTps > 0 ? endToEndTps / theoreticalTps : 0;

	return {
		maxTxPerBlock,
		effectiveTxPerBlock,
		theoreticalTps,
		theoreticalPerHour,
		theoreticalPerDay,
		utilizationTarget,
		avgGasPerTx: avgGas,
		blockGasLimit: chainInfo.blockGasLimit,
		blockTime,
		endToEndTps,
		endToEndPerHour,
		endToEndPerDay,
		efficiency,
		estimateTimeForRecords: (records: number) => {
			const rate = endToEndTps > 0 ? endToEndTps : theoreticalTps;
			const seconds = rate > 0 ? records / rate : Infinity;
			const minutes = seconds / 60;
			const hours = minutes / 60;
			const days = hours / 24;

			let formatted: string;
			if (days >= 1) {
				formatted = `~${days.toFixed(1)} days`;
			} else if (hours >= 1) {
				formatted = `~${hours.toFixed(1)} hours`;
			} else if (minutes >= 1) {
				formatted = `~${minutes.toFixed(1)} minutes`;
			} else {
				formatted = `~${seconds.toFixed(0)} seconds`;
			}

			return { seconds, minutes, hours, days, formatted };
		},
	};
}

export function formatTheoreticalReport(analysis: TheoreticalAnalysis): string {
	const lines = [
		"─── Theoretical Analysis ──────────────────────────",
		`Block Gas Limit:     ${analysis.blockGasLimit.toLocaleString()}`,
		`Block Time:          ${analysis.blockTime}s`,
		`Avg Gas Per Tx:      ${analysis.avgGasPerTx.toLocaleString()}`,
		`Utilization Target:  ${(analysis.utilizationTarget * 100).toFixed(0)}%`,
		"",
		`Max Tx/Block (100%): ${analysis.maxTxPerBlock}`,
		`Eff Tx/Block (${(analysis.utilizationTarget * 100).toFixed(0)}%):  ${analysis.effectiveTxPerBlock}`,
		`Theoretical TPS:     ${analysis.theoreticalTps.toFixed(2)}`,
		`Theoretical/Hour:    ${analysis.theoreticalPerHour.toLocaleString()}`,
		`Theoretical/Day:     ${analysis.theoreticalPerDay.toLocaleString()}`,
		"",
		`End-to-End TPS:      ${analysis.endToEndTps.toFixed(2)}`,
		`Efficiency:          ${(analysis.efficiency * 100).toFixed(1)}%`,
		`End-to-End/Hour:     ${analysis.endToEndPerHour.toLocaleString()}`,
		`End-to-End/Day:      ${analysis.endToEndPerDay.toLocaleString()}`,
	];
	return lines.join("\n");
}
