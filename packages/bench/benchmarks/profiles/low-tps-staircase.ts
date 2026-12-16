import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

export const profile: BenchmarkProfile = {
	name: "low-tps-staircase",
	description: "32 wallets, 3 steps (20,100,200), total 960 txs",
	version: "2.0.0",

	walletCount: 16,
	fundingPerWallet: parseEther("0.005"),

	phases: [
		{ duration: 3, rate: 20, name: "step-1pct" },
		{ duration: 3, rate: 100, name: "step-5pct" },
		{ duration: 3, rate: 200, name: "step-10pct" },
	],

	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		// Short profile — don't wait minutes for stragglers.
		trackingTimeoutMs: 30_000,
		// Allow plenty of in-flight headroom so the lib isn't artificially throttled.
		maxInFlight: 4096,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
	],
};
