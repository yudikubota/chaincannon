import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Baseline 100 TPS — upper-tier chain-capacity check.
 *
 * Part of the 10/50/100 TPS baseline trio. Only run this after both
 * baseline-10tps and baseline-50tps pass cleanly. On public L2 testnets
 * 100 TPS often runs into mempool rate limits, backpressure, or RPC
 * throttling — the overshoot flag in the report tells you which.
 *
 * Funding assumption (sized for polygon-amoy):
 *   16 wallets × 0.4 native = 6.4 native. At ~60 gwei effective, each wallet
 *   can send ~320 self-transfers. 100 TPS × 50s / 16 wallets = ~313 txs/wallet,
 *   right at budget — raise `fundingPerWallet` if the chain charges more.
 */
export const profile: BenchmarkProfile = {
	name: "baseline-100tps",
	description: "100 TPS sustained for 30s — upper-tier chain-capacity check",
	version: "2.0.0",

	walletCount: 16,
	fundingPerWallet: parseEther("0.4"),

	phases: [
		{ duration: 10, rate: 20, rampTo: 100, name: "warm-up" },
		{ duration: 30, rate: 100, name: "sustain-100" },
		{ duration: 10, rate: 100, rampTo: 0, name: "cool-down" },
	],

	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		trackingTimeoutMs: 120_000,
		// 100 TPS × ~5s avg latency = ~500 in-flight; 4096 gives comfortable headroom.
		maxInFlight: 4096,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
		{
			name: "adaptiveGas",
			options: { targetLatencyMs: 5000, targetTps: 100 },
		},
	],
};
