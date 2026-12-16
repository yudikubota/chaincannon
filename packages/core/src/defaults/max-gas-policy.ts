import { ConfigurationError } from "../error-config.js";
import type {
	GasEvaluation,
	GasPolicy,
	GasPolicyDecision,
	MaxGasOptions,
} from "../interfaces/gas-policy.js";

function validateLimit(field: string, value: bigint | undefined): void {
	if (value !== undefined && (typeof value !== "bigint" || value < 0n))
		throw new ConfigurationError({ field, reason: "invalid" });
}

/** Evaluates the proposed transaction, including replacement fees. docs/design/reliability.md §4. */
export class MaxGasPolicy implements GasPolicy {
	private readonly options: MaxGasOptions;
	constructor(options: MaxGasOptions) {
		if (!options || typeof options !== "object" || Array.isArray(options))
			throw new ConfigurationError({ field: "maxGas.options", reason: "missing" });
		this.options = Object.freeze({ ...options });
		validateLimit("maxGas", options.maxGas);
		validateLimit("maxFeePerGasWei", options.maxFeePerGasWei);
		validateLimit("maxExecutionFeeWei", options.maxExecutionFeeWei);
	}

	evaluate(input: GasEvaluation): GasPolicyDecision {
		const gas = input.proposed.gas;
		const fees = input.proposed.fees;
		const feeCap = fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
		if (this.options.maxGas !== undefined && gas > this.options.maxGas) {
			return { action: "reject", reason: "Gas limit exceeds maxGas" };
		}
		if (this.options.maxFeePerGasWei !== undefined && feeCap > this.options.maxFeePerGasWei) {
			return { action: "reject", reason: "Fee cap exceeds maxFeePerGasWei" };
		}
		if (
			this.options.maxExecutionFeeWei !== undefined &&
			gas * feeCap > this.options.maxExecutionFeeWei
		) {
			return { action: "reject", reason: "Execution fee exceeds maxExecutionFeeWei" };
		}
		return { action: "approve" };
	}
}
