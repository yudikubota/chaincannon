import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * ETH Transfer Scaling Staircase
 *
 * Progressively increases send rate to find each chain's TPS ceiling
 * using simple zero-value ETH transfers (21,000 gas each).
 *
 * Pattern: warm-up → ramp → sustain → ramp → sustain → ramp → sustain → cool-down
 * Each sustain phase holds steady long enough for statistically meaningful measurement.
 */
export const profile: BenchmarkProfile = {
	name: "eth-transfer-staircase",
	description: "Progressive rate scaling with simple ETH transfers to find the chain TPS ceiling",
	version: "2.0.0",

	walletCount: 10,
	fundingPerWallet: parseEther("0.005"),

	phases: [
		// Warm-up: establish baseline, let nonces settle
		{ duration: 10, rate: 2, name: "warm-up" },

		// Step 1: Light load
		{ duration: 15, rate: 2, rampTo: 20, name: "ramp-1" },
		{ duration: 20, rate: 20, name: "sustain-20" },

		// Step 2: Moderate load
		{ duration: 15, rate: 20, rampTo: 50, name: "ramp-2" },
		{ duration: 20, rate: 50, name: "sustain-50" },

		// Step 3: Heavy load — most L2 testnets start struggling here
		{ duration: 15, rate: 50, rampTo: 100, name: "ramp-3" },
		{ duration: 20, rate: 100, name: "sustain-100" },

		// Cool-down: let in-flight txs confirm
		{ duration: 10, rate: 100, rampTo: 0, name: "cool-down" },
	],

	// Zero-value self-transfer: costs 21,000 gas but preserves all ETH in wallets.
	// After the benchmark, remaining funds can be swept back to treasury.
	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
	],
};
