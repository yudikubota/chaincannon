import { BenchValidationError } from "./errors.js";
import type { ChainCannonBenchConfig, FireOptions, PhaseConfig } from "./types.js";

export function validateBenchConfig(config: ChainCannonBenchConfig): void {
	if (
		config.historyLimit !== undefined &&
		(!Number.isSafeInteger(config.historyLimit) || config.historyLimit < 0)
	)
		throw new BenchValidationError("historyLimit");
	if (
		config.progressInterval !== undefined &&
		(!Number.isFinite(config.progressInterval) || config.progressInterval <= 0)
	)
		throw new BenchValidationError("progressInterval");
}

function validRate(value: number): boolean {
	return Number.isFinite(value) && value >= 0;
}

function validatePhase(phase: PhaseConfig, index: number): void {
	if (!Number.isFinite(phase.duration) || phase.duration <= 0)
		throw new BenchValidationError(`phases[${index}].duration`);
	if (!validRate(phase.rate)) throw new BenchValidationError(`phases[${index}].rate`);
	if (phase.rampTo !== undefined && !validRate(phase.rampTo))
		throw new BenchValidationError(`phases[${index}].rampTo`);
}

export function validateFireOptions(options: FireOptions): void {
	if (typeof options.transaction !== "function") throw new BenchValidationError("transaction");
	if (options.duration !== undefined && options.amount !== undefined)
		throw new BenchValidationError("duration/amount");
	if (options.rate !== undefined && options.phases !== undefined)
		throw new BenchValidationError("rate/phases");
	if (options.amount !== undefined && (!Number.isSafeInteger(options.amount) || options.amount < 0))
		throw new BenchValidationError("amount");
	if (
		options.duration !== undefined &&
		(!Number.isFinite(options.duration) || options.duration <= 0)
	)
		throw new BenchValidationError("duration");
	if (options.rate !== undefined && !validRate(options.rate))
		throw new BenchValidationError("rate");
	if (options.phases === undefined) return;
	if (!Array.isArray(options.phases) || options.phases.length === 0)
		throw new BenchValidationError("phases");
	options.phases.forEach(validatePhase);
}
