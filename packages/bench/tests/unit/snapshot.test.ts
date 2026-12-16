import { describe, expect, it } from "vitest";
import { buildResultSummary } from "../../src/metrics/aggregator.js";
import { MetricsCollector } from "../../src/metrics/collector.js";
import { buildSnapshot } from "../../src/metrics/snapshot.js";

describe("buildSnapshot", () => {
	it("builds a valid progress snapshot", () => {
		const collector = new MetricsCollector();
		collector.recordSubmission(100);
		collector.recordFinalReceipt({
			submissionLatencyMs: 100,
			inclusionLatencyMs: 1000,
			finalityLatencyMs: 500,
			endToEndLatencyMs: 1600,
		});
		collector.recordGas(21000n, 20000000000n);

		const snapshot = buildSnapshot(
			collector,
			{
				operations: 10,
				submitted: 10,
				confirmed: 8,
				failed: 1,
				reverted: 0,
				dropped: 1,
				unresolved: 0,
			},
			5.0,
			{ peak: 7 },
			0,
			20,
		);

		expect(snapshot.elapsed).toBe(5.0);
		expect(snapshot.currentPhase).toBe(0);
		expect(snapshot.targetRate).toBe(20);
		expect(snapshot.submitted).toBe(10);
		expect(snapshot.operations).toBe(10);
		expect(snapshot.confirmed).toBe(8);
		expect(snapshot.failed).toBe(1);
		expect(snapshot.reverted).toBe(0);
		expect(snapshot.dropped).toBe(1);
		// on-chain pending: submitted - confirmed - reverted - dropped = 10 - 8 - 0 - 1
		expect(snapshot.inFlight).toBe(1);
		expect(snapshot.inFlightPeak).toBe(7);
		expect(snapshot.currentTps).toBe(8 / 5);
		expect(snapshot.submissionLatency).toHaveProperty("p50");
		expect(snapshot.gasUsed).toHaveProperty("p50");
	});

	it("returns 0 tps when elapsed is 0", () => {
		const collector = new MetricsCollector();
		const snapshot = buildSnapshot(
			collector,
			{ submitted: 0, confirmed: 0, failed: 0, reverted: 0, dropped: 0 },
			0,
			{ peak: 0 },
			0,
			10,
		);

		expect(snapshot.currentTps).toBe(0);
	});

	it("includes errors when provided", () => {
		const collector = new MetricsCollector();
		const errors = { nonce: 3, rpc: 1 };

		const snapshot = buildSnapshot(
			collector,
			{ submitted: 5, confirmed: 1, failed: 4, reverted: 0, dropped: 0 },
			1.0,
			{ peak: 0 },
			0,
			10,
			errors,
		);

		expect(snapshot.errors).toEqual(errors);
	});

	it("falls back to counters.errors when errors param not provided", () => {
		const collector = new MetricsCollector();
		const counterErrors = { estimation: 2 };

		const snapshot = buildSnapshot(
			collector,
			{ submitted: 3, confirmed: 1, failed: 2, reverted: 0, dropped: 0, errors: counterErrors },
			1.0,
			{ peak: 0 },
			0,
			10,
		);

		expect(snapshot.errors).toEqual(counterErrors);
	});

	it("includes optional currentPhaseName", () => {
		const collector = new MetricsCollector();
		const snapshot = buildSnapshot(
			collector,
			{ submitted: 0, confirmed: 0, failed: 0, reverted: 0, dropped: 0 },
			0,
			{ peak: 0 },
			1,
			5,
			undefined,
			"warmup",
		);

		expect(snapshot.currentPhaseName).toBe("warmup");
	});
});

describe("buildResultSummary", () => {
	it("keeps operation outcomes separate from signed attempts", () => {
		const summary = buildResultSummary(
			new MetricsCollector(),
			{
				operations: 5,
				submitted: 4,
				confirmed: 2,
				reverted: 1,
				failed: 1,
				dropped: 0,
				unresolved: 1,
				signedAttempts: 6,
				walletsUsed: 1,
				firstSubmitAt: 1000,
				lastSubmitAt: 2000,
				firstBlockTimestamp: 10,
				lastBlockTimestamp: 12,
			},
			{ chainId: 1, blockGasLimit: 30_000_000n, blockTime: 2, gasPrice: 1n },
			4,
		);
		expect(summary.totalOperations).toBe(5);
		expect(summary.totalSignedAttempts).toBe(6);
		expect(summary.totalUnresolved).toBe(1);
		expect(
			summary.totalConfirmed +
				summary.totalReverted +
				summary.totalFailed +
				summary.totalUnresolved,
		).toBe(5);
		expect(summary.submissionTps).toBe(4);
	});
});
