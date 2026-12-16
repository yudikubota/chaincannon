import { performance } from "node:perf_hooks";
import type { ChaosProxy, ProxyMode } from "./chaos-proxy.js";
import type { ChaosStep } from "./plan.js";

export interface ChaosEvent {
	readonly mode: ProxyMode;
	/** Seconds since the schedule started (performance.now based). */
	readonly atSeconds: number;
}

/** Flips the proxy mode on a timeline relative to fire start and logs each flip. */
export class ChaosSchedule {
	readonly events: ChaosEvent[] = [];
	private readonly timers: NodeJS.Timeout[] = [];
	private startedAt = 0;

	constructor(
		private readonly proxy: ChaosProxy,
		private readonly steps: readonly ChaosStep[],
	) {}

	start(): void {
		this.startedAt = performance.now();
		for (const step of this.steps) {
			this.timers.push(setTimeout(() => this.apply(step.mode), step.atSeconds * 1000));
			const restoreAt = (step.atSeconds + step.durationSeconds) * 1000;
			this.timers.push(setTimeout(() => this.apply("pass"), restoreAt));
		}
	}

	/** Cancel pending flips and restore pass-through. */
	stop(): void {
		for (const timer of this.timers) clearTimeout(timer);
		this.timers.length = 0;
		if (this.proxy.currentMode() !== "pass") this.apply("pass");
	}

	private apply(mode: ProxyMode): void {
		this.proxy.setMode(mode);
		this.events.push({ mode, atSeconds: (performance.now() - this.startedAt) / 1000 });
	}
}
