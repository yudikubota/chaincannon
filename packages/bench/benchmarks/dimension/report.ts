import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ErrorBreakdown, Percentiles, PhaseResult, Result } from "@chaincannon/bench";
import type { ChaosEvent } from "./chaos-schedule.js";
import type { ProxyStats } from "./chaos-proxy.js";
import type { CostSummary } from "./cost.js";
import type { RunPlan } from "./plan.js";
import type { CostEstimate } from "./preflight.js";
import type { FailoverEvent, RunRecorder, StallWindow } from "./recorder.js";
import type { SpendSnapshot } from "./spend-guard.js";
import type { SweepSummary } from "./sweep.js";
import type { VerificationReport } from "./verify.js";

export interface PhaseReport {
	readonly name: string;
	readonly durationSeconds: number;
	readonly targetTps: number;
	readonly submitTps: number;
	readonly confirmTps: number;
	readonly submitted: number;
	readonly confirmed: number;
	readonly failed: number;
}

export interface LatencyReport {
	readonly p50: number;
	readonly p95: number;
	readonly p99: number;
	readonly max: number;
	readonly count: number;
}

export interface DimensionReport {
	readonly schema: 1;
	readonly runId: string;
	readonly chain: { name: string; chainId: number; mainnet: boolean; endpointIds: string[] };
	readonly counter: { address: string; deployedThisRun: boolean; idBase: string };
	readonly treasury: { address: string; balanceBeforeWei: string };
	readonly plan: RunPlan;
	readonly estimate: CostEstimate;
	readonly aborted: { bySpendCap: boolean };
	readonly phases: PhaseReport[];
	readonly endToEndLatencyMs: LatencyReport;
	readonly totals: {
		planned: number;
		operations: number;
		/** Planned mints for which no operation was ever created. */
		neverCreated: number;
		submitted: number;
		confirmed: number;
		unresolved: number;
	};
	readonly failures: {
		libByCategory: ErrorBreakdown;
		byKind: Record<string, number>;
		/** Kind plus sanitized cause class and diagnostic code (field/reason, RPC method and code). */
		byDetail: Record<string, number>;
	};
	readonly longestConfirmationStall: StallWindow;
	readonly endpoints: {
		submissionsByEndpoint: Record<string, number>;
		failoverCount: number;
		failoverEvents: FailoverEvent[];
		chaosTimeline: ChaosEvent[];
		proxy: ProxyStats | null;
	};
	readonly cost: CostSummary;
	readonly spend: SpendSnapshot;
	readonly verification: VerificationReport;
	readonly sweep: SweepSummary | null;
	readonly verdict: "PASS" | "FAIL";
}

export interface ReportInput {
	readonly runId: string;
	readonly chain: DimensionReport["chain"];
	readonly counter: DimensionReport["counter"];
	readonly treasury: DimensionReport["treasury"];
	readonly plan: RunPlan;
	readonly estimate: CostEstimate;
	readonly result: Result;
	readonly recorder: RunRecorder;
	readonly chaos: { timeline: ChaosEvent[]; proxy: ProxyStats | null };
	readonly cost: CostSummary;
	readonly spend: SpendSnapshot;
	readonly verification: VerificationReport;
	readonly sweep: SweepSummary | null;
}

export function buildReport(input: ReportInput): DimensionReport {
	const { result, recorder } = input;
	const failedChecks = input.verification.checks.filter((check) => check.status === "FAIL");
	return {
		schema: 1,
		runId: input.runId,
		chain: input.chain,
		counter: input.counter,
		treasury: input.treasury,
		plan: input.plan,
		estimate: input.estimate,
		aborted: { bySpendCap: input.spend.tripped },
		phases: result.phases.map(toPhaseReport),
		endToEndLatencyMs: toLatency(result.summary.endToEndLatency),
		totals: {
			planned: input.plan.mints,
			operations: result.summary.totalOperations,
			neverCreated: Math.max(0, input.plan.mints - result.summary.totalOperations),
			submitted: result.summary.totalSubmitted,
			confirmed: result.summary.totalConfirmed,
			unresolved: result.summary.totalUnresolved,
		},
		failures: {
			libByCategory: result.summary.errors,
			byKind: Object.fromEntries(recorder.failureKinds),
			byDetail: Object.fromEntries(recorder.failureDetails),
		},
		longestConfirmationStall: recorder.stall(),
		endpoints: {
			submissionsByEndpoint: Object.fromEntries(recorder.submissionsByEndpoint),
			failoverCount: recorder.failoverCount,
			failoverEvents: recorder.failovers,
			chaosTimeline: input.chaos.timeline,
			proxy: input.chaos.proxy,
		},
		cost: input.cost,
		spend: input.spend,
		verification: input.verification,
		sweep: input.sweep,
		verdict: failedChecks.length === 0 ? "PASS" : "FAIL",
	};
}

function toPhaseReport(phase: PhaseResult): PhaseReport {
	const seconds = phase.duration > 0 ? phase.duration : 1;
	return {
		name: phase.phaseName ?? `phase-${phase.phaseIndex}`,
		durationSeconds: phase.duration,
		targetTps: phase.targetRate,
		submitTps: phase.actualRate,
		confirmTps: phase.confirmed / seconds,
		submitted: phase.submitted,
		confirmed: phase.confirmed,
		failed: phase.failed,
	};
}

function toLatency(latency: Percentiles): LatencyReport {
	return {
		p50: latency.p50,
		p95: latency.p95,
		p99: latency.p99,
		max: latency.max,
		count: latency.count,
	};
}

export async function writeReportJson(dir: string, report: DimensionReport): Promise<string> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, "dimension-report.json");
	const json = JSON.stringify(
		report,
		(_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
		2,
	);
	await writeFile(path, json, "utf-8");
	return path;
}
