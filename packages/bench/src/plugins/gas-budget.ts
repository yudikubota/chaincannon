import {
	type ChainCannonPlugin,
	type GasEvaluation,
	type GasPolicy,
	type GasPolicyDecision,
	type GasSettlement,
	InvalidTransactionError,
} from "@chaincannon/core";

export interface BudgetGasOptions {
	totalBudget: bigint;
	pauseOnLowBudget?: boolean;
	onLowBudget?: (remaining: bigint, spent: bigint) => void;
}

class BudgetGasPolicy implements GasPolicy {
	private totalSpent = 0n;
	private readonly settled = new Set<string>();
	private readonly reservations = new Map<string, bigint>();
	private reserved = 0n;
	constructor(private readonly opts: BudgetGasOptions) {}

	evaluate(input: GasEvaluation): GasPolicyDecision {
		const previous = this.reservations.get(input.operationId) ?? 0n;
		const remaining = this.opts.totalBudget - this.totalSpent - this.reserved + previous;
		if (remaining < this.opts.totalBudget / 10n)
			this.opts.onLowBudget?.(remaining, this.totalSpent);
		if (input.executionFeeBoundWei <= remaining) {
			this.reservations.set(input.operationId, input.executionFeeBoundWei);
			this.reserved += input.executionFeeBoundWei - previous;
			return { action: "approve" };
		}
		const reason = `Budget exhausted: spent ${this.totalSpent} of ${this.opts.totalBudget} wei`;
		return this.opts.pauseOnLowBudget
			? { action: "defer", waitMs: 10_000, reason }
			: { action: "reject", reason };
	}

	onConfirmed(input: GasSettlement): void {
		if (this.settled.has(input.operationId)) return;
		this.settled.add(input.operationId);
		this.release(input.operationId);
		this.totalSpent += input.gasUsed * input.effectiveGasPrice;
	}

	release(operationId: string): void {
		const reservation = this.reservations.get(operationId);
		if (reservation === undefined) return;
		this.reservations.delete(operationId);
		this.reserved -= reservation;
	}
}

export const budgetGas: ChainCannonPlugin<BudgetGasOptions> = (context, options) => {
	if (!options)
		throw new InvalidTransactionError({ field: "budgetGas.options", reason: "missing" });
	if (options.totalBudget < 0n)
		throw new InvalidTransactionError({ field: "budgetGas.totalBudget", reason: "invalid" });
	const policy = new BudgetGasPolicy(options);
	const unregisterPolicy = context.registerGasPolicy(policy);
	const unregisterFailed = context.observe("submissionFailed", ({ entry }) =>
		policy.release(entry.operationId),
	);
	return () => {
		unregisterFailed();
		unregisterPolicy();
	};
};
