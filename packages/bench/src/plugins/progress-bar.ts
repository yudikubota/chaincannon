import type { BenchPlugin } from "./bench-plugin.js";

export interface ProgressBarOptions {
	total?: number;
	barWidth?: number;
}

export const progressBar: BenchPlugin<ProgressBarOptions> = {
	kind: "bench",
	setup(context, options) {
		const total = options?.total;
		const barWidth = options?.barWidth ?? 30;
		const unregister = context.observeProgress((snap) => {
			const confirmed = snap.confirmed;
			const failed = snap.failed + snap.reverted + snap.dropped;
			let bar = "";
			if (total && total > 0) {
				const progress = Math.min(confirmed / total, 1);
				const filled = Math.round(progress * barWidth);
				bar = `${"█".repeat(filled)}${"░".repeat(barWidth - filled)} ${(progress * 100).toFixed(1)}% `;
			}
			const line =
				`\r[${snap.elapsed.toFixed(0)}s] ${bar}` +
				`Sub: ${snap.submitted} Conf: ${confirmed} ` +
				(failed > 0 ? `Fail: ${failed} ` : "") +
				`TPS: ${snap.currentTps.toFixed(1)} ` +
				`e2e: ${snap.endToEndLatency.count > 0 ? `${snap.endToEndLatency.p50}ms` : "—"}`;
			process.stdout.write(`${line}   `);
		});
		return () => {
			unregister();
			process.stdout.write("\n");
		};
	},
};
