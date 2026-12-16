import { performance } from "node:perf_hooks";
import type { AdvancedChainCannon } from "@chaincannon/core/advanced";
import { shouldBailout, submitOne } from "./chaincannon-fire.js";
import type { MetricsCollector } from "./metrics/collector.js";
import { PhaseRunner } from "./phase-runner.js";
import type { RunState } from "./run-ledger.js";
import type { ChainCannonBenchConfig, FireOptions, PhaseConfig, PhaseResult } from "./types.js";

export interface PhaseRunnerDeps {
	readonly cannon: AdvancedChainCannon;
	readonly config: ChainCannonBenchConfig;
	readonly run: RunState;
	readonly collector: MetricsCollector;
	readonly nextIndex: { value: number };
}

function expectedOperations(phase: PhaseConfig, elapsedSeconds: number): number {
	const elapsed = Math.min(elapsedSeconds, phase.duration);
	const initial = phase.rate * elapsed;
	if (phase.rampTo === undefined || !Number.isFinite(phase.duration))
		return Math.max(0, Math.floor(initial));
	const ramp = ((phase.rampTo - phase.rate) * elapsed * elapsed) / (2 * phase.duration);
	return Math.max(0, Math.floor(initial + ramp));
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(finish, ms);
		function finish(): void {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		}
		signal.addEventListener("abort", finish, { once: true });
	});
}

function dispatch(deps: PhaseRunnerDeps, options: FireOptions): void {
	const { run, cannon, nextIndex } = deps;
	const task = submitOne({
		cannon,
		run,
		factory: options.transaction,
		iterationIndex: nextIndex.value++,
	});
	const tracked = task.finally(() => run.submissionTasks.delete(tracked));
	run.submissionTasks.add(tracked);
}

/** The timed loop polls a floored schedule and can end short of an uncapped phase's quota; never waits for capacity. */
function fillQuota(
	deps: PhaseRunnerDeps,
	options: FireOptions,
	targetIndex: number,
	concurrency: number,
): number {
	let peak = 0;
	const limit = Math.min(targetIndex, options.amount ?? Number.POSITIVE_INFINITY);
	while (deps.nextIndex.value < limit && !deps.run.producer.signal.aborted) {
		if (shouldBailout(deps.run, deps.config.bailout)) break;
		if (deps.run.submissionTasks.size >= concurrency) break;
		dispatch(deps, options);
		peak = Math.max(peak, deps.run.submissionTasks.size);
	}
	return peak;
}

export async function runPhase(
	phaseRunner: PhaseRunner,
	options: FireOptions,
	deps: PhaseRunnerDeps,
): Promise<PhaseResult> {
	const phase = phaseRunner.currentPhase;
	const index = phaseRunner.phaseIndex;
	const start = performance.now();
	const submitted = deps.run.counters.submitted;
	const confirmed = deps.run.counters.confirmed;
	const failed = deps.run.counters.failed;
	const startIndex = deps.nextIndex.value;
	const concurrency = deps.config.maxInFlight ?? 64;
	let peak = 0;
	while (!deps.run.producer.signal.aborted) {
		if (shouldBailout(deps.run, deps.config.bailout)) break;
		if (options.amount !== undefined && deps.nextIndex.value >= options.amount) break;
		const elapsedMs = performance.now() - start;
		if (elapsedMs >= phase.duration * 1000) break;
		const expected = expectedOperations(phase, elapsedMs / 1000);
		while (
			deps.nextIndex.value - startIndex < expected &&
			!deps.run.producer.signal.aborted &&
			(options.amount === undefined || deps.nextIndex.value < options.amount)
		) {
			if (deps.run.submissionTasks.size >= concurrency)
				await Promise.race(deps.run.submissionTasks);
			if (deps.run.producer.signal.aborted) break;
			if (shouldBailout(deps.run, deps.config.bailout)) break;
			if (performance.now() - start >= phase.duration * 1000) break;
			dispatch(deps, options);
			peak = Math.max(peak, deps.run.submissionTasks.size);
		}
		await delay(Math.min(5, phase.duration * 1000 - elapsedMs), deps.run.producer.signal);
	}
	if (Number.isFinite(phase.duration) && peak < concurrency) {
		const quota = expectedOperations(phase, phase.duration);
		peak = Math.max(peak, fillQuota(deps, options, startIndex + quota, concurrency));
	}
	const activeEnded = performance.now();
	const inFlightAtEnd = deps.run.submissionTasks.size;
	await Promise.allSettled(deps.run.submissionTasks);
	const duration = (activeEnded - start) / 1000;
	const targetRate = phase.rampTo ?? phase.rate;
	const actualRate = duration > 0 ? (deps.run.counters.submitted - submitted) / duration : 0;
	const metrics = deps.collector.snapshot();
	return {
		phaseIndex: index,
		phaseName: phase.name,
		duration,
		targetRate,
		actualRate,
		submitted: deps.run.counters.submitted - submitted,
		confirmed: deps.run.counters.confirmed - confirmed,
		failed: deps.run.counters.failed - failed,
		submissionLatency: metrics.submissionLatency,
		endToEndLatency: metrics.endToEndLatency,
		inFlightPeak: peak,
		inFlightAtEnd,
		overshoot: targetRate > 0 && peak >= concurrency && actualRate < targetRate * 0.9,
	};
}

export async function fireLoop(
	options: FireOptions,
	deps: PhaseRunnerDeps,
): Promise<PhaseResult[]> {
	const runner = options.phases
		? new PhaseRunner(options.phases)
		: PhaseRunner.fromSingleRate(
				options.rate ?? 10,
				options.amount === undefined ? (options.duration ?? 10) : Number.POSITIVE_INFINITY,
			);
	runner.start();
	const results: PhaseResult[] = [];
	while (!runner.isComplete() && !deps.run.producer.signal.aborted) {
		if (options.amount !== undefined && deps.nextIndex.value >= options.amount) break;
		results.push(await runPhase(runner, options, deps));
		if (!runner.isComplete()) runner.tick(performance.now());
	}
	return results;
}
