import { parseEther } from "viem";
import type { BenchmarkProfile } from "../lib/types.js";

/**
 * Anvil Max TPS — push the local node and the lib to find ceilings.
 *
 * Climbs from 200 → 2000 tx/s with many wallets and a fat in-flight window.
 * Run only against a local anvil node with 1s interval mining enabled.
 *
 * anvil --mnemonic "$BENCHMARK_MNEMONIC" --derivation-path "m/44'/60'/1'/0" --block-time 2 --gas-limit 100000000 --disable-console-log -q
 */
export const profile: BenchmarkProfile = {
	name: "anvil-max-tps",
	description: "Aggressive ramp on local anvil to discover TPS ceiling",
	version: "2.0.0",

	walletCount: 64,
	fundingPerWallet: parseEther("0.05"),

	phases: [
		{ duration: 5, rate: 50, name: "warm-up" },
		{ duration: 10, rate: 200, name: "step-200" },
		{ duration: 10, rate: 500, name: "step-500" },
		{ duration: 10, rate: 1000, name: "step-1000" },
		{ duration: 10, rate: 2000, name: "step-2000" },
		{ duration: 5, rate: 2000, rampTo: 0, name: "cool-down" },
	],

	transaction: (ctx) => ({
		to: ctx.wallet.address,
		value: 0n,
	}),

	cannonConfig: {
		trackingTimeoutMs: 60_000,
		maxInFlight: 16384,
	},

	plugins: [
		{
			name: "consoleReporter",
			options: { showConfirmations: false, showErrors: true },
		},
	],
};
