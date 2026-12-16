import { performance } from "node:perf_hooks";
import {
	type ChainCannonPlugin,
	type GasEvaluation,
	type GasPolicy,
	type GasPolicyDecision,
	InvalidTransactionError,
} from "@chaincannon/core";
import type { AdvancedFinalReceiptEvent as FinalReceiptEvent } from "@chaincannon/core/advanced";
import { clampFees, feeCap, sameFees, scaleFees } from "./gas-fees.js";

export interface AdaptiveGasOptions {
	/** Target end-to-end latency in milliseconds. */
	targetLatencyMs?: number;
	targetTps?: number;
	minGasPrice?: bigint;
	maxGasPrice?: bigint;
	adjustmentFactor?: number;
	evaluateEveryN?: number;
}

class AdaptiveGasPolicy implements GasPolicy {
	private readonly opts: Required<AdaptiveGasOptions>;
	private confirmationCount = 0;
	private recentTps: number[] = [];
	private recentLatencies: number[] = [];
	private currentMultiplier = 1;
	private startTime = performance.now();

	constructor(opts: AdaptiveGasOptions) {
		this.opts = {
			targetLatencyMs: opts.targetLatencyMs ?? 0,
			targetTps: opts.targetTps ?? 0,
			minGasPrice: opts.minGasPrice ?? 1_000_000_000n,
			maxGasPrice: opts.maxGasPrice ?? 500_000_000_000n,
			adjustmentFactor: opts.adjustmentFactor ?? 0.1,
			evaluateEveryN: opts.evaluateEveryN ?? 10,
		};
		if (this.opts.minGasPrice < 0n || this.opts.maxGasPrice < this.opts.minGasPrice)
			throw new InvalidTransactionError({ field: "adaptiveGas.priceRange", reason: "invalid" });
		if (
			!Number.isFinite(this.opts.adjustmentFactor) ||
			this.opts.adjustmentFactor <= 0 ||
			this.opts.adjustmentFactor >= 1 ||
			!Number.isInteger(this.opts.evaluateEveryN) ||
			this.opts.evaluateEveryN < 1 ||
			!Number.isFinite(this.opts.targetTps) ||
			this.opts.targetTps < 0 ||
			!Number.isFinite(this.opts.targetLatencyMs) ||
			this.opts.targetLatencyMs < 0
		)
			throw new InvalidTransactionError({ field: "adaptiveGas.adjustment", reason: "invalid" });
	}

	evaluate(input: GasEvaluation): GasPolicyDecision {
		const quotedCap = feeCap(input.quote.fees);
		const proposedCap = feeCap(input.proposed.fees);
		if (quotedCap > this.opts.maxGasPrice) {
			return { action: "defer", waitMs: 2000, reason: "Quoted fee exceeds adaptive maximum" };
		}
		if (proposedCap > this.opts.maxGasPrice)
			return { action: "reject", reason: "Proposed fee exceeds adaptive maximum" };
		const scaled = scaleFees(
			input.quote.fees,
			BigInt(Math.round(this.currentMultiplier * 1000)),
			1000n,
		);
		const desired = clampFees(scaled, this.opts.minGasPrice, this.opts.maxGasPrice);
		if (input.phase === "replacement") {
			// Replacement fees must stay at or above the core pipeline's proposed bump.
			return { action: "approve" };
		}
		// Respect an explicit request or an earlier policy's fee override.
		if (!sameFees(input.proposed.fees, input.quote.fees)) return { action: "approve" };
		if (sameFees(input.proposed.fees, desired)) return { action: "approve" };
		return { action: "approve", fees: desired };
	}

	onConfirmed(): void {
		this.confirmationCount++;
		const elapsed = (performance.now() - this.startTime) / 1000;
		const currentTps = elapsed > 0 ? this.confirmationCount / elapsed : 0;
		this.recentTps.push(currentTps);
		if (this.recentTps.length > 20) this.recentTps.shift();
		if (this.confirmationCount % this.opts.evaluateEveryN === 0) this.adjust();
	}

	onReceipt(event: FinalReceiptEvent): void {
		const latency = event.latency?.endToEndLatencyMs;
		if (latency === undefined) return;
		this.recentLatencies.push(latency);
		if (this.recentLatencies.length > 20) this.recentLatencies.shift();
	}

	private adjust(): void {
		if (this.opts.targetTps > 0 && this.recentTps.length > 0) {
			const average = this.recentTps.reduce((sum, rate) => sum + rate, 0) / this.recentTps.length;
			const ratio = average / this.opts.targetTps;
			if (ratio < 0.8) this.currentMultiplier *= 1 + this.opts.adjustmentFactor;
			if (ratio > 1.2) this.currentMultiplier *= 1 - this.opts.adjustmentFactor;
		}
		if (this.opts.targetLatencyMs > 0 && this.recentLatencies.length > 0) {
			const average =
				this.recentLatencies.reduce((sum, latency) => sum + latency, 0) /
				this.recentLatencies.length;
			const ratio = average / this.opts.targetLatencyMs;
			if (ratio > 1.2) this.currentMultiplier *= 1 + this.opts.adjustmentFactor;
			if (ratio < 0.8) this.currentMultiplier *= 1 - this.opts.adjustmentFactor;
		}
		this.currentMultiplier = Math.max(0.5, Math.min(5, this.currentMultiplier));
	}
}

export const adaptiveGas: ChainCannonPlugin<AdaptiveGasOptions> = (context, options) => {
	if (!options)
		throw new InvalidTransactionError({ field: "adaptiveGas.options", reason: "missing" });
	const policy = new AdaptiveGasPolicy(options);
	const unregisterPolicy = context.registerGasPolicy(policy);
	const unregisterObserver = context.observe("confirmed", (event) => policy.onReceipt(event));
	return () => {
		unregisterObserver();
		unregisterPolicy();
	};
};
