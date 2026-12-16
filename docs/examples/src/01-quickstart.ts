import { ChainCannon } from "@chaincannon/core";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

export async function main(): Promise<void> {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("PRIVATE_KEY", "1")],
	});

	try {
		// Reconcile wallet nonces before the first send instead of lazily inside it.
		await cannon.init();

		// Resolves once an RPC accepted the transaction. Tracking continues in the background.
		const ref = await cannon.send({ to: recipient, value: 1n });
		console.log(`accepted: operation ${ref.operationId}, nonce ${ref.nonce}`);

		// Resolves with a canonical receipt at the configured depth (1 confirmation by default).
		const final = await cannon.waitForConfirmation(ref);
		console.log(`confirmed ${final.hash} in block ${final.finality.receipt.blockNumber}`);

		// send + waitForConfirmation in one call.
		const second = await cannon.sendAndWait({ to: recipient, value: 2n });
		console.log(`confirmed ${second.hash}`);
	} finally {
		// Drain mode (the default) waits up to 60 s for in-flight work to settle.
		const closed = await cannon.close();
		// Log IDs and hashes only: unresolved records hold signed transactions.
		for (const op of closed.unresolved) console.error(`unresolved at close: ${op.ref.operationId}`);
	}
}

runIfMain(import.meta, main);
