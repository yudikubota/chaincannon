import { InvalidTransactionError } from "@chaincannon/core";
import type { BenchPlugin } from "./bench-plugin.js";

export interface MetricsExportOptions {
	onMetrics: (metrics: ExportedMetrics) => void | Promise<void>;
}

export interface ExportedMetrics {
	timestamp: number;
	elapsed: number;
	submitted: number;
	confirmed: number;
	reverted: number;
	dropped: number;
	failed: number;
	tps: number;
	submissionLatencyP50: number;
	submissionLatencyP99: number;
	chainLatencyP50: number;
	chainLatencyP99: number;
	endToEndLatencyP50: number;
	endToEndLatencyP99: number;
	errors: Record<string, number>;
}

export const metricsExport: BenchPlugin<MetricsExportOptions> = {
	kind: "bench",
	setup(context, options) {
		if (!options?.onMetrics)
			throw new InvalidTransactionError({ field: "metricsExport.onMetrics", reason: "missing" });
		const onMetrics = options.onMetrics;
		const unregister = context.observeProgress((snap) =>
			onMetrics({
				timestamp: Date.now(),
				elapsed: snap.elapsed,
				submitted: snap.submitted,
				confirmed: snap.confirmed,
				reverted: snap.reverted,
				dropped: snap.dropped,
				failed: snap.failed,
				tps: snap.currentTps,
				submissionLatencyP50: snap.submissionLatency.p50,
				submissionLatencyP99: snap.submissionLatency.p99,
				chainLatencyP50: snap.inclusionLatency.p50,
				chainLatencyP99: snap.inclusionLatency.p99,
				endToEndLatencyP50: snap.endToEndLatency.p50,
				endToEndLatencyP99: snap.endToEndLatency.p99,
				errors: Object.fromEntries(
					Object.entries(snap.errors).filter(
						(entry): entry is [string, number] => entry[1] !== undefined,
					),
				),
			}),
		);
		return () => unregister();
	},
};
