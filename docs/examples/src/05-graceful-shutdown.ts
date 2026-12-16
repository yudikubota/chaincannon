import { setTimeout as sleep } from "node:timers/promises";
import {
	ChainCannon,
	type CloseResult,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "@chaincannon/core";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

function report(result: CloseResult): void {
	if (result.complete) {
		console.log("every operation settled");
		return;
	}
	// Each unresolved record may still execute on chain. Persist it and reconcile it later
	// with waitForConfirmation(record.ref); never re-send it as a new transaction.
	for (const record of result.unresolved) {
		const { operationId, wallet, nonce, hashes } = record.ref;
		console.warn(`unresolved ${operationId} (${record.state}) ${wallet}#${nonce} ${hashes.join(",")}`);
	}
	for (const failure of result.cleanupErrors) {
		console.warn(`cleanup failed in ${failure.component}: ${failure.cause.message}`);
	}
}

export async function main(): Promise<void> {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("PRIVATE_KEY", "1")],
	});
	const stopping = new AbortController();
	const stop = () => stopping.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);

	try {
		await cannon.init();
		while (!stopping.signal.aborted) {
			try {
				// Aborting before broadcast fails the send as not submitted; after a possible
				// broadcast it becomes unknown. Either way the signal never "unsends" a transaction.
				const ref = await cannon.send({ to: recipient, value: 1n }, { signal: stopping.signal });
				console.log(`accepted ${ref.hashes[0]}`);
			} catch (error) {
				if (error instanceof SubmissionUnknownError) {
					console.warn(`unknown outcome for ${error.ref.operationId}; reconcile later`);
					continue;
				}
				if (!(error instanceof SubmissionFailedError)) throw error;
				if (stopping.signal.aborted) break;
				await sleep(1_000);
			}
		}
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		// Drain: stop admitting, let admitted work finish (including fee bumps) until the deadline,
		// then return whatever is still unresolved.
		report(await cannon.close({ mode: "drain", timeoutMs: 30_000 }));
	}
}

runIfMain(import.meta, main);
