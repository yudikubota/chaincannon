import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Baseline 50 TPS — mid-tier chain-capacity check.
 *
 * Part of the 10/50/100 TPS baseline trio. Only run this after baseline-10tps
 * confirms cleanly — otherwise you can't separate chain issues from lib issues
 * when 50 TPS fails.
 *
 * Funding assumption (sized for polygon-amoy):
 *   10 wallets × 0.3 native = 3.0 native. At ~60 gwei effective, each wallet
 *   can send ~240 self-transfers. 50 TPS × 50s / 10 wallets = 250 txs/wallet,
 *   so this is right at budget — increase `fundingPerWallet` if the chain's
 *   gas price is higher than assumed.
 */
export const profile: BenchmarkProfile = {
	name: "baseline-50tps",
	description: "50 TPS sustained for 30s — mid-tier chain-capacity check",
	version: "2.0.0",

	walletCount: 10,
	fundingPerWallet: parseEther("0.3"),

	phases: [
		{ duration: 10, rate: 10, rampTo: 50, name: "warm-up" },
		{ duration: 30, rate: 50, name: "sustain-50" },
		{ duration: 10, rate: 50, rampTo: 0, name: "cool-down" },
	],

	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		trackingTimeoutMs: 90_000,
		// Headroom: 50 TPS × ~5s avg latency = ~250 in-flight; 2048 is well over.
		maxInFlight: 2048,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
		{
			name: "adaptiveGas",
			options: { targetLatencyMs: 5000, targetTps: 50 },
		},
	],
};
