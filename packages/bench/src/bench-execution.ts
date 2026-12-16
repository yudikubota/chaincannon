import { performance } from "node:perf_hooks";
import type { AdvancedChainCannon } from "@chaincannon/core/advanced";
import { startProgress } from "./bench-output.js";
import { fireLoop } from "./chaincannon-phase.js";
import { buildResultSummary } from "./metrics/aggregator.js";
import type { RunState } from "./run-ledger.js";
import type { ChainCannonBenchConfig, FireOptions, ProgressSnapshot, Result } from "./types.js";

export interface BenchExecutionInput {
	readonly cannon: AdvancedChainCannon;
	readonly config: ChainCannonBenchConfig;
	readonly run: RunState;
	readonly options: FireOptions;
	readonly observers: Set<(snapshot: ProgressSnapshot) => void | Promise<void>>;
	readonly saveReport: () => Promise<string | null>;
}

export async function executeBenchRun(input: BenchExecutionInput): Promise<Result> {
	const { cannon, config, run, options } = input;
	await cannon.init();
	run.progressTimer = startProgress(run, options, input.observers, config.progressInterval ?? 1000);
	try {
		run.phases = await fireLoop(options, {
			cannon,
			config,
			run,
			collector: run.collector,
			nextIndex: { value: 0 },
		});
		run.activeEndedAt = performance.now();
		await Promise.allSettled([...run.refs.values()].map((ref) => cannon.waitForConfirmation(ref)));
		run.refs.clear();
		await new Promise<void>((resolve) => setImmediate(resolve));
		const endedAt = performance.now();
		const duration = (endedAt - run.startedAt) / 1000;
		const first = run.counters.firstSubmitAt;
		const last = run.counters.lastSubmitAt;
		run.result = {
			summary: buildResultSummary(
				run.collector,
				{ ...run.counters, walletsUsed: run.wallets.size },
				run.chain,
				duration,
				run.errors,
			),
			phases: run.phases,
			chain: { ...run.chain },
			startedAt: run.startedAt,
			endedAt,
			duration,
			activeDuration: (run.activeEndedAt - run.startedAt) / 1000,
			sendingDuration: first > 0 && last > first ? (last - first) / 1000 : 0,
		};
		if (config.reportPath) await input.saveReport();
		return run.result;
	} finally {
		if (run.progressTimer) clearInterval(run.progressTimer);
		run.progressTimer = undefined;
	}
}
