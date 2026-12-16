import {
	type ChainCannonPlugin,
	type GasEvaluation,
	type GasPolicy,
	type GasPolicyDecision,
	InvalidTransactionError,
} from "@chaincannon/core";
import { feeCap } from "./gas-fees.js";

export interface ScheduleEntry {
	startHour: number;
	endHour: number;
	maxGasPrice: bigint;
	/** The bench fire loop controls rate; gas policy cannot apply this value. */
	rateMultiplier?: number;
}

export interface ScheduledGasOptions {
	schedule: ScheduleEntry[];
	defaultMaxGasPrice: bigint;
	utcOffset?: number;
}

class ScheduledGasPolicy implements GasPolicy {
	constructor(private readonly opts: ScheduledGasOptions) {}

	evaluate(input: GasEvaluation): GasPolicyDecision {
		const currentHour = this.getCurrentHour();
		const entry = this.opts.schedule.find((window) => this.matches(window, currentHour));
		const maxPrice = entry?.maxGasPrice ?? this.opts.defaultMaxGasPrice;
		if (feeCap(input.proposed.fees) <= maxPrice) return { action: "approve" };
		return {
			action: "defer",
			waitMs: 10_000,
			reason: `Fee cap exceeds schedule maximum for hour ${currentHour}`,
		};
	}

	private getCurrentHour(): number {
		const offset = this.opts.utcOffset ?? 0;
		return (new Date().getUTCHours() + offset + 24) % 24;
	}

	private matches(entry: ScheduleEntry, hour: number): boolean {
		if (entry.startHour <= entry.endHour) return hour >= entry.startHour && hour < entry.endHour;
		return hour >= entry.startHour || hour < entry.endHour;
	}
}

export const scheduledGas: ChainCannonPlugin<ScheduledGasOptions> = (context, options) => {
	if (!options)
		throw new InvalidTransactionError({ field: "scheduledGas.options", reason: "missing" });
	if (options.defaultMaxGasPrice < 0n || options.schedule.some((entry) => entry.maxGasPrice < 0n))
		throw new InvalidTransactionError({ field: "scheduledGas.maxGasPrice", reason: "invalid" });
	if (
		(options.utcOffset !== undefined &&
			(!Number.isInteger(options.utcOffset) || Math.abs(options.utcOffset) > 23)) ||
		options.schedule.some(
			(entry) =>
				!Number.isInteger(entry.startHour) ||
				!Number.isInteger(entry.endHour) ||
				entry.startHour < 0 ||
				entry.startHour > 23 ||
				entry.endHour < 0 ||
				entry.endHour > 23,
		)
	)
		throw new InvalidTransactionError({ field: "scheduledGas.schedule", reason: "invalid" });
	const unregister = context.registerGasPolicy(new ScheduledGasPolicy(options));
	return () => unregister();
};
