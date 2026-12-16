import type { PhaseConfig } from "@chaincannon/bench";
import type { ChainMeta } from "../lib/types.js";
import type { DimensionArgs } from "./args.js";

export type ChaosMode = "503" | "blackhole";

export interface ChaosStep {
	readonly mode: ChaosMode;
	readonly atSeconds: number;
	readonly durationSeconds: number;
}

export interface RunPlan {
	readonly mints: number;
	readonly peakTps: number;
	readonly phases: PhaseConfig[];
	readonly expectedSeconds: number;
	readonly chaos: ChaosStep[];
}

interface Volume {
	readonly mints: number;
	readonly tps: number;
}

const RAMP_SHARE = 0.15;
const HOLD_SHARE = 0.7;
const COOL_SHARE = 0.15;
const CHAOS_503_AT = 0.4;
const CHAOS_BLACKHOLE_AT = 0.7;

/** Defaults: testnets 10k mints at 50 TPS, ethereum-sepolia 2k at 10, mainnets 5k at 25. */
export function defaultVolume(meta: ChainMeta): Volume {
	if (meta.mainnet) return { mints: 5_000, tps: 25 };
	if (meta.name === "ethereum-sepolia") return { mints: 2_000, tps: 10 };
	return { mints: 10_000, tps: 50 };
}

export function buildPlan(meta: ChainMeta, args: DimensionArgs): RunPlan {
	const defaults = defaultVolume(meta);
	const mints = args.mints ?? defaults.mints;
	const peakTps = args.tps ?? defaults.tps;
	const phases = buildPhases(mints, peakTps);
	const expectedSeconds = phases.reduce((sum, phase) => sum + phase.duration, 0);
	return { mints, peakTps, phases, expectedSeconds, chaos: buildChaos(expectedSeconds, args) };
}

/** Ramp up, hold at peak, cool down; operation counts split 15/70/15. */
export function buildPhases(mints: number, peakTps: number): PhaseConfig[] {
	const lowTps = Math.max(1, Math.round(peakTps / 10));
	const meanRampTps = (lowTps + peakTps) / 2;
	const rampSeconds = Math.max(1, Math.ceil((mints * RAMP_SHARE) / meanRampTps));
	const holdSeconds = Math.max(1, Math.ceil((mints * HOLD_SHARE) / peakTps));
	const coolSeconds = Math.max(1, Math.ceil((mints * COOL_SHARE) / meanRampTps));
	return [
		{ name: "ramp", duration: rampSeconds, rate: lowTps, rampTo: peakTps },
		{ name: "hold", duration: holdSeconds, rate: peakTps },
		{ name: "cool-down", duration: coolSeconds, rate: peakTps, rampTo: lowTps },
	];
}

function buildChaos(expectedSeconds: number, args: DimensionArgs): ChaosStep[] {
	const at503 = Math.round(expectedSeconds * CHAOS_503_AT);
	const atBlackhole = Math.round(expectedSeconds * CHAOS_BLACKHOLE_AT);
	const window = Math.max(1, Math.min(args.chaosSeconds, atBlackhole - at503 - 1));
	return [
		{ mode: "503", atSeconds: at503, durationSeconds: window },
		{ mode: "blackhole", atSeconds: atBlackhole, durationSeconds: window },
	];
}
