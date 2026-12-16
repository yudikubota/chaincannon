import type { BlockStats } from "./block-tracker.js";
import type { ReportData } from "./report.js";
import type { Percentiles } from "./types.js";

// ─── Format Report (View) ───────────────────────────────────────

export function formatReport(data: ReportData): string {
	const r = data.result;
	const s = r.summary;
	const lines: string[] = [];

	// Header
	lines.push("─── ChainCannon Report ────────────────────────");
	lines.push("");
	lines.push(`  Timestamp:       ${data.timestamp}`);
	lines.push(`  Active duration: ${r.activeDuration.toFixed(2)}s (submission period)`);
	lines.push(`  Total duration:  ${r.duration.toFixed(2)}s (incl. confirmation wait)`);
	lines.push(`  Chain ID:        ${r.chain.chainId}`);
	lines.push(`  Block Gas Limit: ${BigInt(r.chain.blockGasLimit).toLocaleString()}`);

	// Throughput
	lines.push("");
	lines.push("─── Throughput ────────────────────────────────");
	lines.push(`  Operations:       ${pad(s.totalOperations, 10)}`);
	lines.push(`  Submitted:        ${pad(s.totalSubmitted, 10)}`);
	lines.push(`  Signed attempts:  ${pad(s.totalSignedAttempts, 10)}`);
	lines.push(
		`  Confirmed:        ${pad(s.totalConfirmed, 10)}  (${pct(s.totalConfirmed, s.totalSubmitted)})`,
	);
	lines.push(
		`  Reverted:         ${pad(s.totalReverted, 10)}  (${pct(s.totalReverted, s.totalSubmitted)})`,
	);
	lines.push(
		`  Dropped:          ${pad(s.totalDropped, 10)}  (${pct(s.totalDropped, s.totalSubmitted)})`,
	);
	lines.push(
		`  Failed:           ${pad(s.totalFailed, 10)}  (${pct(s.totalFailed, s.totalSubmitted)})`,
	);
	lines.push(`  Unresolved:       ${pad(s.totalUnresolved, 10)}`);
	lines.push("");
	lines.push(`  Submission TPS:   ${pad(s.submissionTps.toFixed(2), 10)}`);
	lines.push(`  Settlement TPS:   ${pad(s.settlementTps.toFixed(2), 10)}`);
	lines.push(`  End-to-End TPS:   ${pad(s.endToEndTps.toFixed(2), 10)}`);
	lines.push("");
	lines.push(`  Theoretical TPS:  ${pad(s.theoreticalTps.toFixed(2), 10)}`);
	lines.push(`  Efficiency:       ${pad(`${(s.efficiency * 100).toFixed(1)}%`, 10)}`);

	// Latency
	lines.push("");
	lines.push("─── Latency ───────────────────────────────────");
	lines.push("                             p50      p95      p99      max");
	lines.push(`  Submission (app→RPC)  ${fmtLatencyRow(s.submissionLatency)}`);
	lines.push(`  Inclusion             ${fmtLatencyRow(s.inclusionLatency)}`);
	lines.push(`  Finality              ${fmtLatencyRow(s.finalityLatency)}`);
	lines.push(`  End-to-end (app→app)  ${fmtLatencyRow(s.endToEndLatency)}`);

	// Gas
	if (s.gasUsed.count > 0) {
		lines.push("");
		lines.push("─── Gas ───────────────────────────────────────");
		lines.push(`  Avg used:     ${pad(s.gasUsed.avg.toFixed(0), 14)}`);
		lines.push(`  p95 used:     ${pad(String(s.gasUsed.p95), 14)}`);
		lines.push(`  Avg price:    ${pad(s.gasPrice.avg.toFixed(0), 14)} wei`);
	}

	// Cost summary
	if (data.cost.transactionsCosted > 0) {
		lines.push("");
		lines.push("─── Cost ──────────────────────────────────────");
		lines.push(`  Total gas used:   ${BigInt(data.cost.totalGasUsed).toLocaleString()}`);
		lines.push(`  Total gas cost:   ${data.cost.totalGasCostEth}`);
		lines.push(`  Retained receipts: ${data.cost.transactionsCosted}`);
	}
	if (data.historyTruncated > 0) {
		lines.push("");
		lines.push(
			`  Report history: ${data.transactions.length}/${data.historyTotal} operations retained ` +
				`(limit ${data.historyLimit}, ${data.historyTruncated} truncated)`,
		);
	}

	// Errors
	const errorEntries = Object.entries(s.errors).filter(([, v]) => v && v > 0);
	if (errorEntries.length > 0) {
		lines.push("");
		lines.push("─── Errors ────────────────────────────────────");
		for (const [category, count] of errorEntries) {
			lines.push(`  ${category.padEnd(30)} ${count}`);
		}
	}

	// Phases
	if (r.phases.length > 1) {
		lines.push("");
		lines.push("─── Phases ────────────────────────────────────");
		for (const phase of r.phases) {
			const name = phase.phaseName ?? `Phase ${phase.phaseIndex}`;
			const flag = phase.overshoot ? " [OVERSHOOT]" : "";
			lines.push(
				`  ${name.padEnd(16)} ${phase.duration.toFixed(1)}s  ` +
					`rate: ${phase.actualRate.toFixed(1)}/${phase.targetRate} tx/s  ` +
					`sub: ${phase.submitted}  conf: ${phase.confirmed}  ` +
					`peakIF: ${phase.inFlightPeak}${flag}`,
			);
		}
		const anyOvershoot = r.phases.some((p) => p.overshoot);
		if (anyOvershoot) {
			lines.push("");
			lines.push("  [OVERSHOOT] offered rate > chain capacity — latency numbers");
			lines.push("  in this phase include app-side backpressure, not just chain latency.");
		}
	}

	// Block histogram
	if (data.blocks.length > 0) {
		lines.push("");
		lines.push(formatBlockHistogram(data.blocks));
	}

	// Theoretical
	if (data.theoretical) {
		const t = data.theoretical;
		lines.push("");
		lines.push("─── Theoretical Analysis ──────────────────────");
		lines.push(`  Block gas limit:    ${pad(t.blockGasLimit.toLocaleString(), 15)}`);
		lines.push(`  Block time:         ${pad(`${t.blockTime.toFixed(1)}s`, 15)}`);
		lines.push(`  Avg gas/tx:         ${pad(t.avgGasPerTx.toLocaleString(), 15)}`);
		lines.push(`  Utilization:        ${pad(`${(t.utilizationTarget * 100).toFixed(0)}%`, 15)}`);
		lines.push(`  Max tx/block:       ${pad(String(t.maxTxPerBlock), 15)}`);
		lines.push(`  Eff tx/block:       ${pad(String(t.effectiveTxPerBlock), 15)}`);
		lines.push(`  Theoretical TPS:    ${pad(t.theoreticalTps.toFixed(2), 15)}`);
		lines.push(`  Theoretical/hour:   ${pad(t.theoreticalPerHour.toLocaleString(), 15)}`);
		lines.push(`  End-to-End TPS:     ${pad(t.endToEndTps.toFixed(2), 15)}`);
		lines.push(`  Efficiency:         ${pad(`${(t.efficiency * 100).toFixed(1)}%`, 15)}`);
	}

	return lines.join("\n");
}

// ─── Block Histogram ────────────────────────────────────────────

function formatBlockHistogram(blocks: BlockStats[], barWidth = 30): string {
	if (blocks.length === 0) return "";

	const sorted = [...blocks].sort((a, b) => a.blockNumber - b.blockNumber);
	const maxTx = Math.max(...sorted.map((b) => b.txCount));
	const lines: string[] = ["─── Transactions Per Block ────────────────────"];

	for (const block of sorted) {
		const barLen = maxTx > 0 ? Math.round((block.txCount / maxTx) * barWidth) : 0;
		const bar = "█".repeat(barLen) + "░".repeat(barWidth - barLen);
		lines.push(
			`  #${String(block.blockNumber).padEnd(10)} ${bar} ${String(block.txCount).padStart(5)} tx`,
		);
	}

	const totalTx = sorted.reduce((sum, b) => sum + b.txCount, 0);
	const avgTx = totalTx / sorted.length;
	lines.push("");
	lines.push(`  ${sorted.length} blocks | ${totalTx} txs | avg ${avgTx.toFixed(1)} tx/block`);

	if (sorted.length >= 2) {
		const intervals: number[] = [];
		for (let i = 1; i < sorted.length; i++) {
			const curr = sorted[i];
			const prev = sorted[i - 1];
			if (curr && prev) intervals.push(curr.timestamp - prev.timestamp);
		}
		if (intervals.length > 0) {
			const avgBlockTime = intervals.reduce((a, b) => a + b, 0) / intervals.length;
			lines.push(`  Measured block time: ${avgBlockTime.toFixed(1)}s`);
		}
	}

	return lines.join("\n");
}

// ─── Helpers ────────────────────────────────────────────────────

function pad(value: string | number, width: number): string {
	return String(value).padStart(width);
}

function pct(part: number, total: number): string {
	if (total === 0) return "  0.0%";
	return `${((part / total) * 100).toFixed(1).padStart(5)}%`;
}

function fmtLatencyRow(p: Percentiles): string {
	if (p.count === 0) return "   —ms     —ms     —ms     —ms";
	return `${fmtMs(p.p50)} ${fmtMs(p.p95)} ${fmtMs(p.p99)} ${fmtMs(p.max)}`;
}

function fmtMs(ms: number): string {
	if (ms >= 10000) return `${(ms / 1000).toFixed(1)}s`.padStart(8);
	return `${ms}ms`.padStart(8);
}
