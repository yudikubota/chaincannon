import { BPS_DENOMINATOR, MIN_FEE_INCREASE_WEI } from "../defaults-constants.js";
import { ReplacementLimitError } from "../error-state.js";
import type { ReplacementOptions } from "../interfaces/transaction-preparer.js";
import type { ResolvedFees } from "../lifecycle-types.js";

export function ceilDiv(value: bigint, divisor: bigint): bigint {
	return (value + divisor - 1n) / divisor;
}

export function bumpFee(previous: bigint, basisPoints: bigint): bigint {
	const scaled = ceilDiv(previous * basisPoints, BPS_DENOMINATOR);
	return scaled > previous ? scaled : previous + MIN_FEE_INCREASE_WEI;
}

interface BumpInput {
	readonly operationId: string;
	readonly initial: ResolvedFees;
	readonly previous: ResolvedFees;
	readonly freshBaseFeePerGas?: bigint;
	readonly options: ReplacementOptions;
}

function withinCap(value: bigint, absolute: bigint | undefined, input: BumpInput): void {
	if (absolute !== undefined && value > absolute) {
		throw new ReplacementLimitError({ operationId: input.operationId, reason: "absolute-cap" });
	}
}

export function replacementFees(input: BumpInput): ResolvedFees {
	const { initial, previous, options } = input;
	if (initial.type !== previous.type) {
		throw new ReplacementLimitError({ operationId: input.operationId, reason: "policy" });
	}
	if (previous.type === "legacy" && initial.type === "legacy") {
		const gasPrice = bumpFee(previous.gasPrice, options.bumpBps);
		withinCap(gasPrice, options.maxFeePerGasWei, input);
		return { type: "legacy", gasPrice };
	}
	if (previous.type !== "eip1559" || initial.type !== "eip1559") {
		throw new ReplacementLimitError({ operationId: input.operationId, reason: "policy" });
	}
	const maxPriorityFeePerGas = bumpFee(previous.maxPriorityFeePerGas, options.bumpBps);
	const bumpedCap = bumpFee(previous.maxFeePerGas, options.bumpBps);
	const baseRequirement = (input.freshBaseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas;
	const maxFeePerGas = bumpedCap > baseRequirement ? bumpedCap : baseRequirement;
	withinCap(maxPriorityFeePerGas, options.maxPriorityFeePerGasWei, input);
	withinCap(maxFeePerGas, options.maxFeePerGasWei, input);
	return { type: "eip1559", maxFeePerGas, maxPriorityFeePerGas };
}
