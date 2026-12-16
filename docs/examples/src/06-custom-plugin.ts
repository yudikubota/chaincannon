import { ChainCannon, type ChainCannonPlugin } from "@chaincannon/core";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

interface OutcomeCounterOptions {
	readonly label: string;
}

/**
 * Counts final outcomes. Observers run after ChainCannon's own bookkeeping; a throwing observer
 * is reported to `diagnostic` and never affects the transaction.
 */
const outcomeCounter: ChainCannonPlugin<OutcomeCounterOptions> = (context, options) => {
	const label = options?.label ?? "tx";
	const counts = { confirmed: 0, reverted: 0, failed: 0, unknown: 0, lateConfirmed: 0 };
	const unsubscribe = [
		context.observe("confirmed", (event) => {
			counts.confirmed++;
			if (event.late) counts.lateConfirmed++; // settled after its wait had already given up
		}),
		context.observe("reverted", () => {
			counts.reverted++;
		}),
		context.observe("submissionFailed", () => {
			counts.failed++;
		}),
		context.observe("dropped", () => {
			counts.unknown++;
		}),
	];
	// Cleanup runs during close(), in reverse registration order.
	return () => {
		for (const off of unsubscribe) off();
		console.log(label, counts);
	};
};

export async function main(): Promise<void> {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("PRIVATE_KEY", "1")],
	});
	cannon.use(outcomeCounter, { label: "orders" });

	try {
		await cannon.init();
		await Promise.allSettled(
			Array.from({ length: 5 }, () => cannon.sendAndWait({ to: recipient, value: 1n })),
		);
	} finally {
		await cannon.close();
	}
}

runIfMain(import.meta, main);
