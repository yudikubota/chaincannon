import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type AdaptiveGasOptions,
	adaptiveGas,
	type BudgetGasOptions,
	budgetGas,
	type ChainCannonBench,
	type ConsoleReporterOptions,
	consoleReporter,
	InvalidTransactionError,
	type MaxGasOptions,
	maxGas,
	metricsExport,
	type ProgressBarOptions,
	progressBar,
	type ScheduledGasOptions,
	scheduledGas,
} from "@chaincannon/bench";
import type { PluginEntry } from "./types.js";

/** Install a profile's serializable plugins before the cannon initializes. */
export function installProfilePlugins(
	cannon: ChainCannonBench,
	plugins: readonly PluginEntry[],
	resultsDir: string,
): void {
	for (const entry of plugins) installProfilePlugin(cannon, entry, resultsDir);
}

function installProfilePlugin(
	cannon: ChainCannonBench,
	entry: PluginEntry,
	resultsDir: string,
): void {
	switch (entry.name) {
		case "consoleReporter":
			cannon.use(consoleReporter, entry.options as ConsoleReporterOptions);
			return;
		case "adaptiveGas":
			cannon.use(adaptiveGas, entry.options as AdaptiveGasOptions);
			return;
		case "budgetGas":
			cannon.use(budgetGas, entry.options as unknown as BudgetGasOptions);
			return;
		case "scheduledGas":
			cannon.use(scheduledGas, entry.options as unknown as ScheduledGasOptions);
			return;
		case "maxGas":
			cannon.use(maxGas, entry.options as MaxGasOptions);
			return;
		case "progressBar":
			cannon.use(progressBar, entry.options as ProgressBarOptions);
			return;
		case "metricsExport": {
			const path = join(resultsDir, "metrics.ndjson");
			cannon.use(metricsExport, {
				onMetrics: async (metrics) => {
					await appendFile(path, `${JSON.stringify(metrics)}\n`, "utf-8");
				},
			});
			return;
		}
		default:
			throw new InvalidTransactionError({ field: "profile.plugins", reason: "unsupported" });
	}
}
