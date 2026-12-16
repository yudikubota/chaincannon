import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Smoke Test
 *
 * Minimal benchmark to verify the full pipeline works:
 * wallet derivation → funding → sending → confirmation → reporting.
 *
 * Sends zero-value self-transfers to preserve funds.
 * Short duration, low rate — meant for validation, not measurement.
 */
export const profile: BenchmarkProfile = {
	name: "smoke-test",
	description: "Minimal pipeline validation — 3 wallets, low rate, short duration",
	version: "2.0.0",

	walletCount: 3,
	// Polygon Amoy reserves `gasLimit × maxFeePerGas` (~0.004 ETH/tx at 150 Gwei)
	// for mempool admission. 0.1 ETH per wallet covers ~25 reserved sends —
	// enough headroom for this smoke run without triggering mid-run refunds.
	fundingPerWallet: parseEther("0.1"),

	phases: [
		{ duration: 5, rate: 1, name: "warm-up" },
		{ duration: 5, rate: 3, name: "sustain" },
		{ duration: 5, rate: 3, rampTo: 0, name: "cool-down" },
	],

	// A zero-value self-transfer costs gas but leaves the wallet's principal in place.
	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: true, showErrors: true },
		},
	],
};
