import { mkdir } from "node:fs/promises";
import type { Address } from "viem";
import { formatEther } from "viem";
import { ChaosProxy } from "./chaos-proxy.js";
import { collectL1Fees, summarizeCost } from "./cost.js";
import { newIdBase } from "./counter-contract.js";
import { RpcReadError } from "./errors.js";
import { buildPlan, type RunPlan } from "./plan.js";
import { type CostEstimate, runPreflight } from "./preflight.js";
import { buildReport } from "./report.js";
import { writeReportJson } from "./report.js";
import { renderMarkdown, writeReportMarkdown } from "./report-markdown.js";
import { captureStartState, prepareCounter, requestedCounter, totalBalanceWei } from "./run-setup.js";
import { runSendPhase } from "./send-phase.js";
import type { DimensionSession } from "./session.js";
import { sweepWallets, type SweepSummary } from "./sweep.js";
import { verifyRun } from "./verify.js";

const ID_SPAN = 1n << 24n;
const eth = (wei: bigint): string => formatEther(wei);

interface RunContext {
	readonly session: DimensionSession;
	readonly plan: RunPlan;
	readonly estimate: CostEstimate;
	readonly treasuryBalanceWei: bigint;
	readonly balanceBeforeWei: bigint;
	readonly proxy?: ChaosProxy;
	funded: boolean;
	sweep: SweepSummary | null;
}

export async function runSweepMode(session: DimensionSession): Promise<number> {
	console.log(`Sweeping ${session.wallets.length} derived wallets to ${session.treasury.address}`);
	const summary = await performSweep(session);
	console.log(`Swept ${eth(summary.totalSweptWei)}; left in wallets ${eth(summary.leftoverWei)}`);
	return summary.outcomes.some((outcome) => outcome.status === "failed") ? 1 : 0;
}

export async function runMeasured(session: DimensionSession): Promise<number> {
	const plan = buildPlan(session.meta, session.args);
	printPlan(session, plan);
	const preflight = await runPreflight({
		pool: session.pool,
		meta: session.meta,
		plan,
		walletCount: session.wallets.length,
		treasury: session.treasury.address,
		deployNeeded: requestedCounter(session) === undefined,
		maxSpendWei: session.args.maxSpendWei,
	});
	printPreflight(session, preflight.estimate, preflight.treasuryBalanceWei);
	await mkdir(session.resultsDir, { recursive: true });
	const proxy = await startChaosProxy(session);
	const context: RunContext = {
		session,
		plan,
		estimate: preflight.estimate,
		treasuryBalanceWei: preflight.treasuryBalanceWei,
		balanceBeforeWei: await totalBalanceWei(session),
		proxy,
		funded: false,
		sweep: null,
	};
	try {
		return await execute(context);
	} finally {
		await proxy?.stop();
		await emergencySweep(context);
	}
}

async function execute(context: RunContext): Promise<number> {
	const { session, plan, estimate } = context;
	const counter = await prepareCounter(session);
	console.log(
		`  Counter:   ${counter.address} (${counter.deployedThisRun ? "deployed now; reuse with --counter" : "reused"})`,
	);
	const state = await captureStartState(
		session,
		counter.address,
		session.args.noLowWallet ? undefined : estimate.lowWalletTargetWei,
	);
	const idBase = newIdBase();
	const outcome = await runSendPhase({
		session,
		plan,
		estimate,
		counter: counter.address,
		idBase,
		deployWei: counter.deployWei,
		proxy: context.proxy,
		onFunded: () => {
			context.funded = true;
		},
	});
	console.log("\n─── Verifying on chain ───");
	const verification = await verifyRun({
		pool: session.pool,
		counter: counter.address,
		startBlock: state.startBlock,
		supplyBefore: state.supplyBefore,
		idBase,
		idSpan: ID_SPAN,
		wallets: state.nonces,
		recorder: outcome.recorder,
		unresolvedAtClose: outcome.closeResult.unresolved.length,
		lowWalletStartedLow: state.lowWalletStartedLow,
		plannedMints: plan.mints,
		operationsCreated: outcome.result.summary.totalOperations,
		cutBySpendCap: outcome.guard.snapshot().tripped,
		minSuccessBps: session.args.minSuccessBps,
	});
	if (!session.args.skipSweep) {
		console.log("\n─── Sweeping derived wallets back to treasury ───");
		context.sweep = await performSweep(session);
	}
	const mints = [...outcome.recorder.mints.values()];
	const l1Fees = session.meta.l1Fee ? await tryCollectL1Fees(session, mints) : undefined;
	const cost = summarizeCost({
		mints,
		maintenance: outcome.recorder.maintenanceTotals(),
		deployWei: counter.deployWei,
		l1Fees,
		netBalanceDeltaWei: context.balanceBeforeWei - (await totalBalanceWei(session)),
	});
	const report = buildReport({
		runId: session.runId,
		chain: {
			name: session.chain.name,
			chainId: session.chain.chainId,
			mainnet: session.meta.mainnet === true,
			endpointIds: session.chain.rpcEndpoints.map((endpoint) => endpoint.endpointId),
		},
		counter: {
			address: counter.address,
			deployedThisRun: counter.deployedThisRun,
			idBase: idBase.toString(),
		},
		treasury: { address: session.treasury.address, balanceBeforeWei: context.treasuryBalanceWei.toString() },
		plan,
		estimate,
		result: outcome.result,
		recorder: outcome.recorder,
		chaos: { timeline: outcome.chaos?.events ?? [], proxy: context.proxy?.stats() ?? null },
		cost,
		spend: outcome.guard.snapshot(),
		verification,
		sweep: context.sweep,
	});
	const jsonPath = await writeReportJson(session.resultsDir, report);
	await writeReportMarkdown(session.resultsDir, report);
	console.log(`\n${renderMarkdown(report)}`);
	console.log(`Report: ${jsonPath}`);
	console.log(`\nVERDICT: ${report.verdict}${report.aborted.bySpendCap ? " (aborted at spend cap; run incomplete)" : ""}`);
	if (report.verdict === "FAIL") return 1;
	return report.aborted.bySpendCap ? 2 : 0;
}

async function tryCollectL1Fees(session: DimensionSession, mints: Parameters<typeof collectL1Fees>[1]) {
	try {
		return await collectL1Fees(session.pool, mints);
	} catch (error) {
		if (!(error instanceof RpcReadError)) throw error;
		console.log("  warning: could not read L1 fees from receipts; cost excludes them");
		return undefined;
	}
}

function performSweep(session: DimensionSession): Promise<SweepSummary> {
	return sweepWallets(
		{ pool: session.pool, meta: session.meta, treasury: session.treasury.address },
		session.wallets,
	);
}

/** If the run died after funding began, still pull the money back. */
async function emergencySweep(context: RunContext): Promise<void> {
	if (!context.funded || context.sweep || context.session.args.skipSweep) return;
	console.log("\n─── Run failed after funding: sweeping derived wallets back ───");
	context.sweep = await performSweep(context.session).catch(() => null);
}

async function startChaosProxy(session: DimensionSession): Promise<ChaosProxy | undefined> {
	const first = session.chain.rpcEndpoints[0];
	if (session.args.noChaos) return undefined;
	if (!first || session.chain.rpcEndpoints.length < 2) {
		console.log("  warning: chaos needs at least 2 endpoints; running without provider chaos");
		return undefined;
	}
	return ChaosProxy.start(first.url);
}

function printPlan(session: DimensionSession, plan: RunPlan): void {
	console.log(`\nChainCannon dimension run: ${session.chain.name} (${session.chain.chainId})`);
	console.log(`  Endpoints: ${session.pool.endpointIds.join(", ")}`);
	console.log(`  Mints:     ${plan.mints} at peak ${plan.peakTps} TPS over ~${plan.expectedSeconds}s`);
	for (const phase of plan.phases)
		console.log(`    ${phase.name}: ${phase.duration}s ${phase.rate}${phase.rampTo ? ` -> ${phase.rampTo}` : ""} tps`);
	const chaosEnabled = !session.args.noChaos && session.chain.rpcEndpoints.length >= 2;
	for (const step of chaosEnabled ? plan.chaos : [])
		console.log(`  Chaos:     ${step.mode} for ${step.durationSeconds}s at ${step.atSeconds}s`);
}

function printPreflight(session: DimensionSession, estimate: CostEstimate, balance: bigint): void {
	console.log("\n─── Preflight ───");
	console.log(`  Treasury:  ${session.treasury.address as Address}`);
	console.log(`  Balance:   ${eth(balance)}`);
	console.log(`  Quote:     maxFee ${estimate.maxFeePerGasWei} wei/gas, ~${estimate.mintGas} gas per mint`);
	console.log(`  Estimate:  burn ${eth(estimate.consumedWei)} (deploy+fund+mints+sweep, with margin)`);
	console.log(`             float ${eth(estimate.floatWei)} parked in wallets, recovered by sweep`);
	console.log(`  Required:  ${eth(estimate.requiredTreasuryWei)}`);
	const cap = session.args.maxSpendWei;
	if (cap !== undefined && cap < estimate.consumedWei)
		console.log(`  warning: --max-spend ${eth(cap)} is below the burn estimate; expect an abort`);
}
