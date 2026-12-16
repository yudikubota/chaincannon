import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { PhaseRunner } from "../../src/phase-runner.js";

describe("PhaseRunner", () => {
	it("computes total duration", () => {
		const runner = new PhaseRunner([
			{ duration: 10, rate: 5 },
			{ duration: 20, rate: 10 },
		]);
		expect(runner.totalDuration).toBe(30);
	});

	it("returns fixed rate when no ramp", () => {
		const runner = new PhaseRunner([{ duration: 10, rate: 50 }]);
		runner.start();
		expect(runner.getCurrentRate()).toBe(50);
	});

	it("interpolates ramp linearly", () => {
		const runner = new PhaseRunner([{ duration: 10, rate: 10, rampTo: 100 }]);
		const startTime = performance.now();
		runner.start();

		// At halfway point
		const halfwayRate = runner.getCurrentRate(startTime + 5000);
		expect(halfwayRate).toBeCloseTo(55, 0);

		// At end
		const endRate = runner.getCurrentRate(startTime + 10000);
		expect(endRate).toBeCloseTo(100, 0);
	});

	it("transitions between phases", () => {
		const runner = new PhaseRunner([
			{ duration: 1, rate: 10 },
			{ duration: 1, rate: 20 },
		]);
		const startTime = performance.now();
		runner.start();

		expect(runner.phaseIndex).toBe(0);
		expect(runner.tick(startTime + 1100)).toBe(true);
		expect(runner.phaseIndex).toBe(1);
		expect(runner.getCurrentRate()).toBe(20);
	});

	it("reports completion after all phases", () => {
		const runner = new PhaseRunner([{ duration: 1, rate: 10 }]);
		const startTime = performance.now();
		runner.start();

		expect(runner.isComplete()).toBe(false);
		runner.tick(startTime + 1100);
		expect(runner.isComplete()).toBe(true);
	});

	it("creates from single rate", () => {
		const runner = PhaseRunner.fromSingleRate(50, 30);
		expect(runner.phaseCount).toBe(1);
		expect(runner.totalDuration).toBe(30);
		runner.start();
		expect(runner.getCurrentRate()).toBe(50);
	});
});
