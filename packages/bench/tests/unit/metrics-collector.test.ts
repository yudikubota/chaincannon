import { beforeEach, describe, expect, it } from "vitest";
import { MetricsCollector } from "../../src/metrics/collector.js";

describe("MetricsCollector", () => {
	let collector: MetricsCollector;

	beforeEach(() => {
		collector = new MetricsCollector();
	});

	it("records positive submission latency and skips nonpositive values", () => {
		collector.recordSubmission(100);
		collector.recordSubmission(200);
		collector.recordSubmission(0);
		collector.recordSubmission(-5);
		const latency = collector.snapshot().submissionLatency;
		expect(latency.count).toBe(2);
		expect(latency.min).toBe(100);
		expect(latency.max).toBe(200);
	});

	it("records core measured inclusion, finality, and end-to-end durations", () => {
		collector.recordFinalReceipt({
			submissionLatencyMs: 50,
			inclusionLatencyMs: 2000,
			finalityLatencyMs: 500,
			endToEndLatencyMs: 2550,
		});
		const snap = collector.snapshot();
		expect(snap.inclusionLatency.min).toBe(2000);
		expect(snap.finalityLatency.min).toBe(500);
		expect(snap.endToEndLatency.min).toBe(2550);
		expect(snap.submissionLatency.count).toBe(0);
	});

	it("ignores null and nonpositive final receipt durations", () => {
		collector.recordFinalReceipt(null);
		collector.recordFinalReceipt({
			submissionLatencyMs: 0,
			inclusionLatencyMs: 0,
			finalityLatencyMs: -5,
			endToEndLatencyMs: Number.NaN,
		});
		const snap = collector.snapshot();
		expect(snap.inclusionLatency.count).toBe(0);
		expect(snap.finalityLatency.count).toBe(0);
		expect(snap.endToEndLatency.count).toBe(0);
	});

	it("records gas used and effective gas price", () => {
		collector.recordGas(21000n, 1_000_000_000n);
		collector.recordGas(0n, 0n);
		const snap = collector.snapshot();
		expect(snap.gasUsed.count).toBe(1);
		expect(snap.gasUsed.min).toBe(21000);
		expect(snap.gasPrice.count).toBe(1);
		expect(snap.gasPrice.min).toBe(1_000_000_000);
	});

	it("merges and resets all histograms", () => {
		const other = new MetricsCollector();
		collector.recordSubmission(100);
		other.recordSubmission(200);
		other.recordFinalReceipt({
			submissionLatencyMs: 20,
			inclusionLatencyMs: 300,
			finalityLatencyMs: 40,
			endToEndLatencyMs: 360,
		});
		collector.merge(other);
		expect(collector.snapshot().submissionLatency.count).toBe(2);
		expect(collector.snapshot().finalityLatency.count).toBe(1);
		collector.reset();
		expect(collector.snapshot().submissionLatency.count).toBe(0);
		expect(collector.snapshot().finalityLatency.count).toBe(0);
	});
});
