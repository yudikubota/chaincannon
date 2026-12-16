import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Baseline 10 TPS — find the chain-native ceiling at a gentle rate.
 *
 * Part of the 10/50/100 TPS baseline trio. Run this FIRST on a new chain:
 * if 10 TPS doesn't cleanly confirm, there's no point attempting 50 or 100.
 *
 * Funding assumption (sized for polygon-amoy, conservative for others):
 *   5 wallets × 0.2 native = 1.0 native. At ~60 gwei effective gas price,
 *   each wallet can send ~160 self-transfers, which is ~2x the budget
 *   needed for the 50-second run.
 */
export const profile: BenchmarkProfile = {
	name: "baseline-10tps",
	description: "10 TPS sustained for 30s — baseline chain-capacity check",
	version: "2.0.0",

	walletCount: 5,
	fundingPerWallet: parseEther("0.05"),

	phases: [
		{ duration: 3, rate: 2, rampTo: 10, name: "warm-up" },
		{ duration: 5, rate: 10, name: "sustain-10" },
		{ duration: 3, rate: 10, rampTo: 0, name: "cool-down" },
	],

	// Zero-value self-transfer: exercises the send path without moving funds.
	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		// Testnets can be slow; give stragglers time before declaring dropped.
		trackingTimeoutMs: 90_000,
		maxInFlight: 512,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
		{
			name: "adaptiveGas",
			options: { targetLatencyMs: 5000, targetTps: 10 },
		},
	],
};
