import type { CheckResult } from "./verify.js";

/** Default required confirmed share of expected mints; a run below it fails whatever the safety checks say. */
export const MIN_SUCCESS_RATE_BPS = 9_900n;
const BPS = 10_000n;

export interface SuccessRateInput {
	readonly plannedMints: number;
	/** Operations the fire loop actually created; the expectation when the spend cap cut the run. */
	readonly operationsCreated: number;
	readonly cutBySpendCap: boolean;
	readonly confirmed: number;
	readonly minSuccessBps?: bigint;
}

export function checkSuccessRate(input: SuccessRateInput): CheckResult {
	const expected = input.cutBySpendCap ? input.operationsCreated : input.plannedMints;
	const minBps = input.minSuccessBps ?? MIN_SUCCESS_RATE_BPS;
	const required = (BigInt(expected) * minBps + BPS - 1n) / BPS;
	const shortfall = Math.max(0, input.plannedMints - input.operationsCreated);
	const detail =
		`confirmed=${input.confirmed} expected=${expected} required=${required} ` +
		`planned=${input.plannedMints} created=${input.operationsCreated} neverCreated=${shortfall} ` +
		`minSuccess=${Number(minBps) / 100}%` +
		(input.cutBySpendCap ? " (expectation reduced: spend cap cut the run)" : "");
	return {
		name: "success-rate",
		status: BigInt(input.confirmed) >= required ? "PASS" : "FAIL",
		detail,
	};
}
