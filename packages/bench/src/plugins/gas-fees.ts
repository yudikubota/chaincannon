import type { ResolvedFees } from "@chaincannon/core";

export function feeCap(fees: ResolvedFees): bigint {
	return fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
}

export function scaleFees(
	fees: ResolvedFees,
	numerator: bigint,
	denominator: bigint,
): ResolvedFees {
	if (fees.type === "legacy") {
		return { type: "legacy", gasPrice: (fees.gasPrice * numerator) / denominator };
	}
	return {
		type: "eip1559",
		maxFeePerGas: (fees.maxFeePerGas * numerator) / denominator,
		maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * numerator) / denominator,
	};
}

export function clampFees(fees: ResolvedFees, minimum: bigint, maximum: bigint): ResolvedFees {
	const cap = feeCap(fees);
	const target = cap < minimum ? minimum : cap > maximum ? maximum : cap;
	if (target === cap) return fees;
	if (fees.type === "legacy") return { type: "legacy", gasPrice: target };
	const priority = cap === 0n ? 0n : (fees.maxPriorityFeePerGas * target) / cap;
	return { type: "eip1559", maxFeePerGas: target, maxPriorityFeePerGas: priority };
}

export function sameFees(left: ResolvedFees, right: ResolvedFees): boolean {
	if (left.type === "legacy" && right.type === "legacy") return left.gasPrice === right.gasPrice;
	if (left.type === "eip1559" && right.type === "eip1559") {
		return (
			left.maxFeePerGas === right.maxFeePerGas &&
			left.maxPriorityFeePerGas === right.maxPriorityFeePerGas
		);
	}
	return false;
}
