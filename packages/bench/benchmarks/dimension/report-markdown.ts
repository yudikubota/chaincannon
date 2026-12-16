import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatEther } from "viem";
import type { DimensionReport } from "./report.js";

const ether = (wei: string): string => formatEther(BigInt(wei));

export function renderMarkdown(report: DimensionReport): string {
	return [
		`# Dimension run: ${report.chain.name} (${report.chain.chainId}) — ${report.verdict}`,
		"",
		`Run ${report.runId}. Counter ${report.counter.address}${report.counter.deployedThisRun ? " (deployed this run)" : " (reused)"}.`,
		report.aborted.bySpendCap ? "\n**Sending was aborted: the --max-spend cap was crossed.**\n" : "",
		...renderPhases(report),
		...renderLatencyAndFailures(report),
		...renderEndpoints(report),
		...renderCost(report),
		...renderChecks(report),
		"",
	].join("\n");
}

function renderPhases(report: DimensionReport): string[] {
	const rows = report.phases.map(
		(p) =>
			`| ${p.name} | ${p.durationSeconds.toFixed(1)} | ${p.targetTps} | ${p.submitTps.toFixed(1)} | ${p.confirmTps.toFixed(1)} | ${p.submitted} | ${p.confirmed} | ${p.failed} |`,
	);
	return [
		"## Throughput",
		"",
		"| phase | seconds | target TPS | submit TPS | confirm TPS | submitted | confirmed | failed |",
		"|---|---|---|---|---|---|---|---|",
		...rows,
		"",
		`Totals: ${report.totals.operations} of ${report.totals.planned} planned ops created (${report.totals.neverCreated} never created), ${report.totals.submitted} submitted, ${report.totals.confirmed} confirmed, ${report.totals.unresolved} unresolved.`,
		"",
	];
}

function renderLatencyAndFailures(report: DimensionReport): string[] {
	const l = report.endToEndLatencyMs;
	const stall = report.longestConfirmationStall;
	const kinds = Object.entries(report.failures.byKind).map(([kind, n]) => `${kind}=${n}`);
	const details = Object.entries(report.failures.byDetail).map(([kind, n]) => `${kind}=${n}`);
	const categories = Object.entries(report.failures.libByCategory).map(([k, n]) => `${k}=${n}`);
	return [
		"## Latency and failures",
		"",
		`Confirmation latency ms: p50 ${l.p50}, p95 ${l.p95}, p99 ${l.p99}, max ${l.max} (n=${l.count}).`,
		`Longest confirmation stall: ${stall.durationSeconds.toFixed(1)} s starting at ${stall.startSeconds.toFixed(1)} s.`,
		`Failures by category: ${categories.join(", ") || "none"}.`,
		`Failures by kind (class/stage/category): ${kinds.join(", ") || "none"}.`,
		`Failure details (cause class and code): ${details.join(", ") || "none"}.`,
		"",
	];
}

function renderEndpoints(report: DimensionReport): string[] {
	const e = report.endpoints;
	const used = Object.entries(e.submissionsByEndpoint).map(([id, n]) => `${id}=${n}`);
	const chaos = e.chaosTimeline.map((c) => `${c.mode}@${c.atSeconds.toFixed(0)}s`);
	const chaosLine = e.proxy
		? chaos.join(" -> ") || "enabled, but no step was reached before the run ended"
		: "disabled";
	return [
		"## Endpoints",
		"",
		`Submissions per endpoint: ${used.join(", ") || "none"}.`,
		`Failover events (a wallet's submit endpoint changed): ${e.failoverCount}.`,
		`Chaos timeline: ${chaosLine}.`,
		e.proxy
			? `Proxy: ${e.proxy.passed} passed, ${e.proxy.rejected503} returned 503, ${e.proxy.hung} hung, ${e.proxy.upstreamFailures} upstream failures.`
			: "",
		"",
	];
}

function renderCost(report: DimensionReport): string[] {
	const c = report.cost;
	const l1 = c.mintL1FeeWei === null ? "n/a (no l1Fee on this chain)" : `${ether(c.mintL1FeeWei)}`;
	return [
		"## Cost",
		"",
		`Mints: ${c.mintTxCount} tx, execution ${ether(c.mintExecutionWei)}, L1 fee ${l1}, total ${ether(c.mintTotalWei)} (${c.perMintWei} wei per tx).`,
		`Deploy ${ether(c.deployWei)}; maintenance (funding/autoFund) ${c.maintenanceTxCount} tx, ${ether(c.maintenanceWei)}.`,
		`Receipt-derived total: ${ether(c.totalWei)}. Measured net balance delta (treasury + wallets): ${ether(c.netBalanceDeltaWei)}.`,
		report.sweep
			? `Sweep returned ${ether(report.sweep.totalSweptWei.toString())}; ${ether(report.sweep.leftoverWei.toString())} left in wallets.`
			: "Sweep did not run.",
		"",
	];
}

function renderChecks(report: DimensionReport): string[] {
	const rows = report.verification.checks.map((c) => `- ${c.status} ${c.name}: ${c.detail}`);
	return ["## On-chain verification", "", ...rows];
}

export async function writeReportMarkdown(dir: string, report: DimensionReport): Promise<string> {
	const path = join(dir, "dimension-report.md");
	await writeFile(path, renderMarkdown(report), "utf-8");
	return path;
}
