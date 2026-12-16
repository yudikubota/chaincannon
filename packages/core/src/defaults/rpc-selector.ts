import type { RpcCellClass } from "../interfaces/rpc-health.js";

/** Smooth weighted round-robin (nginx); deterministic and proportional within one cycle. */
export class SmoothWeightedRoundRobin {
	private readonly current = new Map<string, number>();

	/** Picks one candidate; ties go to the earliest candidate in input order. */
	pick<T>(
		cell: RpcCellClass,
		candidates: readonly T[],
		idOf: (candidate: T) => string,
		weightOf: (candidate: T) => number,
	): T {
		let best: T | undefined;
		let bestKey = "";
		let bestValue = Number.NEGATIVE_INFINITY;
		let total = 0;
		for (const candidate of candidates) {
			const key = `${cell}:${idOf(candidate)}`;
			const weight = Math.max(0, weightOf(candidate));
			const value = (this.current.get(key) ?? 0) + weight;
			this.current.set(key, value);
			total += weight;
			if (value <= bestValue) continue;
			best = candidate;
			bestKey = key;
			bestValue = value;
		}
		this.current.set(bestKey, bestValue - total);
		return best as T;
	}
}
