import { ChainCannon, type GasPolicy, SubmissionFailedError } from "@chaincannon/core";
import { maxGas } from "@chaincannon/core/plugins";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

// Limits are loose enough for Anvil's 1 gwei starting base fee. Tune them for your chain.
const GWEI = 1_000_000_000n;
const MAX_BASE_FEE = 2n * GWEI;
const MAX_FEE_PER_GAS = 5n * GWEI;

/**
 * Waits for cheaper blocks instead of failing. A deferred initial send is re-quoted after
 * `waitMs`, bounded by `preparationTimeoutMs`; nothing is signed while it waits.
 */
const waitForCheapBlocks: GasPolicy = {
	evaluate({ phase, quote }) {
		if (phase === "replacement") return { action: "approve" };
		const baseFee = quote.baseFeePerGas;
		if (baseFee !== undefined && baseFee > MAX_BASE_FEE) {
			return { action: "defer", waitMs: 2_000, reason: "base fee above 2 gwei" };
		}
		return { action: "approve" };
	},
};

export async function main(): Promise<void> {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("PRIVATE_KEY", "1")],
		gasPolicy: waitForCheapBlocks,
		// Caps that apply only to same-nonce fee bumps.
		replacement: { maxFeePerGasWei: MAX_FEE_PER_GAS, maxReplacements: 3 },
	});

	// Hard caps for every attempt, initial and replacement. maxExecutionFeeWei bounds
	// gasLimit x maxFeePerGas only: it excludes `value` and the L1 data fee on OP-stack chains.
	cannon.use(maxGas, {
		maxGas: 300_000n,
		maxFeePerGasWei: MAX_FEE_PER_GAS,
		maxExecutionFeeWei: 300_000n * MAX_FEE_PER_GAS,
	});

	try {
		await cannon.init();
		const final = await cannon.sendAndWait({ to: recipient, value: 1n });
		console.log(`confirmed ${final.hash}`);
	} catch (error) {
		// A policy rejection happens before signing, so nothing was sent.
		if (error instanceof SubmissionFailedError && error.category === "policy") {
			console.warn("gas cap rejected the send; retry later");
			return;
		}
		throw error;
	} finally {
		await cannon.close();
	}
}

runIfMain(import.meta, main);
