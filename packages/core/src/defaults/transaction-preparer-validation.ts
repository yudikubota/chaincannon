import type { ReplacementOptions } from "../interfaces/transaction-preparer.js";
import type {
	InternalSignedAttempt,
	PreparedIntent,
	ResolvedFees,
	TransactionRequest,
} from "../lifecycle-types.js";
import type { ExposureSummary } from "../rpc-types.js";

export function feeCap(fees: ResolvedFees): bigint {
	return fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
}

export function highestExposedFees(
	family: readonly InternalSignedAttempt[],
	exposures: readonly ExposureSummary[],
): ResolvedFees | undefined {
	const exposed = family.filter((attempt) =>
		exposures.some(
			(item) =>
				item.hash === attempt.hash && (item.invocationCount > 0 || item.accepted || item.uncertain),
		),
	);
	const first = exposed[0]?.transaction.fees;
	if (!first) return undefined;
	return exposed.slice(1).reduce<ResolvedFees>((highest, attempt) => {
		const fees = attempt.transaction.fees;
		if (highest.type === "legacy" && fees.type === "legacy") {
			return {
				type: "legacy",
				gasPrice: highest.gasPrice > fees.gasPrice ? highest.gasPrice : fees.gasPrice,
			};
		}
		if (highest.type === "eip1559" && fees.type === "eip1559") {
			return {
				type: "eip1559",
				maxFeePerGas:
					highest.maxFeePerGas > fees.maxFeePerGas ? highest.maxFeePerGas : fees.maxFeePerGas,
				maxPriorityFeePerGas:
					highest.maxPriorityFeePerGas > fees.maxPriorityFeePerGas
						? highest.maxPriorityFeePerGas
						: fees.maxPriorityFeePerGas,
			};
		}
		return highest;
	}, first);
}

export function sameExecution(a: PreparedIntent, b: PreparedIntent): boolean {
	return (
		a.chainId === b.chainId &&
		a.address.toLowerCase() === b.address.toLowerCase() &&
		a.to.toLowerCase() === b.to.toLowerCase() &&
		a.value === b.value &&
		a.data.toLowerCase() === b.data.toLowerCase() &&
		a.gas === b.gas &&
		a.fees.type === b.fees.type
	);
}

export function sameRequest(
	a: PreparedIntent,
	request: TransactionRequest,
	chainId: number,
	address: string,
): boolean {
	return (
		a.chainId === chainId &&
		a.address.toLowerCase() === address.toLowerCase() &&
		a.to.toLowerCase() === request.to.toLowerCase() &&
		a.value === (request.value ?? 0n) &&
		a.data.toLowerCase() === (request.data ?? "0x").toLowerCase() &&
		(request.gas === undefined || a.gas === request.gas)
	);
}

export function sameOrHigher(candidate: ResolvedFees, minimum: ResolvedFees): boolean {
	if (candidate.type !== minimum.type) return false;
	if (candidate.type === "legacy" && minimum.type === "legacy")
		return candidate.gasPrice >= minimum.gasPrice;
	return (
		candidate.type === "eip1559" &&
		minimum.type === "eip1559" &&
		candidate.maxFeePerGas >= minimum.maxFeePerGas &&
		candidate.maxPriorityFeePerGas >= minimum.maxPriorityFeePerGas
	);
}

export function withinAbsoluteCaps(fees: ResolvedFees, options: ReplacementOptions): boolean {
	if (fees.type === "legacy")
		return options.maxFeePerGasWei === undefined || fees.gasPrice <= options.maxFeePerGasWei;
	return (
		(options.maxFeePerGasWei === undefined || fees.maxFeePerGas <= options.maxFeePerGasWei) &&
		(options.maxPriorityFeePerGasWei === undefined ||
			fees.maxPriorityFeePerGas <= options.maxPriorityFeePerGasWei)
	);
}
