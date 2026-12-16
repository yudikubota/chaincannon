import {
	ChainCannon,
	type FinalReceiptEvent,
	SubmissionFailedError,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "@chaincannon/core";
import { chainId, recipient, runIfMain, signerFromEnv } from "./shared.js";

type Outcome = "confirmed" | "reverted" | "not-sent" | "unknown";

function outcomeOf(result: PromiseSettledResult<FinalReceiptEvent>): Outcome {
	if (result.status === "fulfilled") return "confirmed";
	if (result.reason instanceof TransactionRevertedError) return "reverted";
	if (result.reason instanceof SubmissionFailedError) return "not-sent";
	if (result.reason instanceof SubmissionUnknownError) return "unknown";
	throw result.reason;
}

export async function main(): Promise<void> {
	const local = "http://127.0.0.1:8545";
	const cannon = new ChainCannon({
		chainId,
		// Endpoints must serve the same chain; a mismatching eth_chainId quarantines the endpoint.
		// Each wallet is pinned to one healthy endpoint and moves to another when it fails.
		rpcEndpoints: [
			{ endpointId: "primary", url: process.env.PRIMARY_RPC_URL ?? local },
			{ endpointId: "backup", url: process.env.BACKUP_RPC_URL ?? local },
		],
		// Per-wallet throughput is bounded by one broadcast round trip; add wallets to scale.
		wallets: [signerFromEnv("KEY_1", "1"), signerFromEnv("KEY_2", "2"), signerFromEnv("KEY_3", "3")],
		maxInFlight: 200,
		diagnostic: (event) => console.warn(`[${event.component}] ${event.cause.message}`),
	});

	cannon.on("submitted", (event) => {
		console.log(`${event.hash} accepted by ${event.endpoint.endpointLabel}`);
	});
	cannon.on("replaced", (event) => {
		console.log(`fee bump for ${event.operationId}: ${event.previousHash} -> ${event.hash}`);
	});
	cannon.on("dropped", ({ failure }) => {
		console.warn(`quarantined ${failure.ref.operationId} (${failure.reason}); repair continues`);
	});

	try {
		await cannon.init();
		// The least-busy unpaused wallet is picked. Pass { wallet } to pin one.
		const results = await Promise.allSettled(
			Array.from({ length: 30 }, (_, index) =>
				cannon.sendAndWait({ to: recipient, value: BigInt(index + 1) }),
			),
		);
		const tally: Record<Outcome, number> = { confirmed: 0, reverted: 0, "not-sent": 0, unknown: 0 };
		for (const result of results) tally[outcomeOf(result)]++;
		console.log(tally);
	} finally {
		await cannon.close();
	}
}

runIfMain(import.meta, main);
