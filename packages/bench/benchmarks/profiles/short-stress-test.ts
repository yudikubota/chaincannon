import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Short Stress Test
 *
 * 3-second burst across 10 derived wallets to verify a testnet can sustain
 * close to the requested rate without congesting the mempool. Intentionally
 * small — meant as a first sanity check before longer staircase runs.
 *
 * Self-transfers (zero value) so funds stay with the execution wallets.
 * Gas fields are left to viem/RPC defaults so each chain handles fees natively.
 */
export const profile: BenchmarkProfile = {
	name: "short-stress-test",
	description: "10 wallets, 10 tx/s, 3s burst — testnet sanity check",
	version: "2.0.0",

	walletCount: 10,
	fundingPerWallet: parseEther("0.001"),

	phases: [{ duration: 10, rate: 20, name: "burst" }],

	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		// Short profile — don't wait minutes for a single dropped tx.
		trackingTimeoutMs: 15_000,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
	],
};
