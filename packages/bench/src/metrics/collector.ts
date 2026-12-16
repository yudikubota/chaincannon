import type { FinalReceiptLatency } from "@chaincannon/core";
import * as hdr from "hdr-histogram-js";
import type { Percentiles } from "../types.js";

type HdrHistogram = ReturnType<typeof hdr.build>;

function buildHistogram(highest: number): HdrHistogram {
	return hdr.build({
		lowestDiscernibleValue: 1,
		highestTrackableValue: highest,
		numberOfSignificantValueDigits: 3,
		autoResize: true,
	});
}

function toPercentiles(h: HdrHistogram): Percentiles {
	const max = h.maxValue;
	return {
		min: h.minNonZeroValue,
		p50: Math.min(h.getValueAtPercentile(50), max),
		p95: Math.min(h.getValueAtPercentile(95), max),
		p99: Math.min(h.getValueAtPercentile(99), max),
		max,
		avg: h.mean,
		count: h.totalCount,
	};
}

function recordPositive(histogram: HdrHistogram, value: number): void {
	if (Number.isFinite(value) && value > 0) histogram.recordValue(Math.round(value));
}

export class MetricsCollector {
	readonly submissionLatency = buildHistogram(600000);
	readonly inclusionLatency = buildHistogram(600000);
	readonly finalityLatency = buildHistogram(600000);
	readonly endToEndLatency = buildHistogram(600000);
	readonly gasUsed = buildHistogram(30000000);
	readonly gasPrice = buildHistogram(10_000_000_000_000);

	recordSubmission(latencyMs: number): void {
		recordPositive(this.submissionLatency, latencyMs);
	}

	/** Core measures these durations with its clock. Block timestamps are not latency anchors. */
	recordFinalReceipt(latency: FinalReceiptLatency | null): void {
		if (!latency) return;
		recordPositive(this.inclusionLatency, latency.inclusionLatencyMs);
		recordPositive(this.finalityLatency, latency.finalityLatencyMs);
		recordPositive(this.endToEndLatency, latency.endToEndLatencyMs);
	}

	recordGas(used: bigint, price: bigint): void {
		recordPositive(this.gasUsed, Number(used));
		recordPositive(this.gasPrice, Number(price));
	}

	snapshot(): MetricsSnapshot {
		return {
			submissionLatency: toPercentiles(this.submissionLatency),
			inclusionLatency: toPercentiles(this.inclusionLatency),
			finalityLatency: toPercentiles(this.finalityLatency),
			endToEndLatency: toPercentiles(this.endToEndLatency),
			gasUsed: toPercentiles(this.gasUsed),
			gasPrice: toPercentiles(this.gasPrice),
		};
	}

	merge(other: MetricsCollector): void {
		this.submissionLatency.add(other.submissionLatency);
		this.inclusionLatency.add(other.inclusionLatency);
		this.finalityLatency.add(other.finalityLatency);
		this.endToEndLatency.add(other.endToEndLatency);
		this.gasUsed.add(other.gasUsed);
		this.gasPrice.add(other.gasPrice);
	}

	reset(): void {
		this.submissionLatency.reset();
		this.inclusionLatency.reset();
		this.finalityLatency.reset();
		this.endToEndLatency.reset();
		this.gasUsed.reset();
		this.gasPrice.reset();
	}
}

export interface MetricsSnapshot {
	submissionLatency: Percentiles;
	inclusionLatency: Percentiles;
	finalityLatency: Percentiles;
	endToEndLatency: Percentiles;
	gasUsed: Percentiles;
	gasPrice: Percentiles;
}

export type { HdrHistogram };
export { toPercentiles };
