import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * 1-Wallet Debug Profile
 *
 * Smallest possible test surface: a single wallet sending 1 tx/s for 10s.
 *
 * Purpose: isolate nonce / dispatch / mempool issues without any wallet
 * concurrency. The core pipeline still assigns and tracks each nonce.
 *
 * Use the runner's progress output to inspect this small test surface.
 */
export const profile: BenchmarkProfile = {
	name: "1-wallet-debug",
	description: "Single wallet, 1 tx/s, 10s — for diagnosing nonce/dispatch issues",
	version: "2.0.0",

	walletCount: 1,
	fundingPerWallet: parseEther("0.001"),

	phases: [{ duration: 10, rate: 1, name: "single" }],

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
