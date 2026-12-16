import { ChainCannon } from "@chaincannon/core";
import { autoFund } from "@chaincannon/core/plugins";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

export async function main(): Promise<void> {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("WORKER_KEY", "2")],
		// The treasury must not also be an execution wallet. It sends top-ups through the same
		// nonce ledger and confirmation tracking as normal sends.
		treasury: signerFromEnv("TREASURY_KEY", "1"),
	});

	// Plugins are registered before init. When an RPC rejects a send for insufficient funds,
	// autoFund tops the wallet up, waits for the top-up to confirm, then retries that send once.
	cannon.use(autoFund, {
		refundAmountWei: 10_000_000_000_000_000n, // 0.01 ETH per top-up
		minTopUpWei: 1_000_000_000_000_000n, // lower bound on each top-up amount
	});

	try {
		await cannon.init();
		const final = await cannon.sendAndWait({ to: recipient, value: 1n });
		console.log(`confirmed ${final.hash}`);
	} finally {
		await cannon.close();
	}
}

runIfMain(import.meta, main);
