import type { DecayedCounts } from "./rpc-health-cell.js";

/** Scoring formulas from docs/design/provider-health.md §2; pure functions, no state. */

const PRIOR = 2;
const MIN_LATENCY_SAMPLES = 3;
const MIN_LATENCY_FACTOR = 0.1;
const MIN_WEIGHT = 0.02;
/** Added to both sides so millisecond jitter on a local or co-located node is not read as slowness. */
const LATENCY_SLACK_MS = 20;

/** (good + prior) / (good + bad + prior): 1 on a cold start. */
export function availability(counts: DecayedCounts): number {
	return (counts.good + PRIOR) / (counts.good + counts.bad + PRIOR);
}

export interface LatencySample {
	readonly p95Ms: number | undefined;
	readonly samples: number;
}

export function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle] as number;
	return ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/** clamp((peerMedianP95 + 20) / (ownP95 + 20), 0.1, 1); neutral under 3 own samples or without a second sampled peer. */
export function latencyFactor(own: LatencySample, pool: readonly LatencySample[]): number {
	if (own.p95Ms === undefined || own.samples < MIN_LATENCY_SAMPLES) return 1;
	const sampled = pool
		.filter((item) => item.p95Ms !== undefined && item.samples >= MIN_LATENCY_SAMPLES)
		.map((item) => item.p95Ms as number);
	if (sampled.length < 2) return 1;
	const ratio = (median(sampled) + LATENCY_SLACK_MS) / (Math.max(0, own.p95Ms) + LATENCY_SLACK_MS);
	return Math.min(1, Math.max(MIN_LATENCY_FACTOR, ratio));
}

/** max(0.02, score^2) * ramp: a healthy endpoint is never starved to zero. */
export function routingWeight(score: number, ramp: number): number {
	return Math.max(MIN_WEIGHT, score * score) * ramp;
}
