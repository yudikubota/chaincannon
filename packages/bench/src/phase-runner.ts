import { performance } from "node:perf_hooks";
import type { PhaseConfig } from "./types.js";

export class PhaseRunner {
	private phases: PhaseConfig[];
	private currentPhaseIndex = 0;
	private phaseStartTime = 0;

	constructor(phases: PhaseConfig[]) {
		this.phases = phases;
	}

	get currentPhase(): PhaseConfig {
		return this.phases[this.currentPhaseIndex] as PhaseConfig;
	}

	get phaseIndex(): number {
		return this.currentPhaseIndex;
	}

	get totalDuration(): number {
		return this.phases.reduce((sum, p) => sum + p.duration, 0);
	}

	get phaseCount(): number {
		return this.phases.length;
	}

	start(): void {
		this.currentPhaseIndex = 0;
		this.phaseStartTime = performance.now();
	}

	getCurrentRate(now: number = performance.now()): number {
		const phase = this.currentPhase;
		if (!phase) return 0;

		const elapsed = (now - this.phaseStartTime) / 1000;

		if (phase.rampTo !== undefined) {
			const progress = Math.min(elapsed / phase.duration, 1);
			return phase.rate + (phase.rampTo - phase.rate) * progress;
		}

		return phase.rate;
	}

	tick(now: number = performance.now()): boolean {
		const phase = this.currentPhase;
		if (!phase) return false;

		const elapsed = (now - this.phaseStartTime) / 1000;

		if (elapsed >= phase.duration) {
			this.currentPhaseIndex++;
			this.phaseStartTime = now;
			return this.currentPhaseIndex < this.phases.length;
		}

		return true;
	}

	isComplete(): boolean {
		return this.currentPhaseIndex >= this.phases.length;
	}

	static fromSingleRate(rate: number, duration: number): PhaseRunner {
		return new PhaseRunner([{ duration, rate }]);
	}
}
