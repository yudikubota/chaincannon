import {
	ChainCannon,
	DuplicateOperationError,
	SubmissionFailedError,
	type SubmissionRef,
	SubmissionUnknownError,
	TransactionRevertedError,
	type TransactionRequest,
} from "@chaincannon/core";
import { chainId, recipient, rpcEndpoints, runIfMain, signerFromEnv } from "./shared.js";

// ─── Your side: message shape and durable store ───

/** One message from Kafka, SQS, etc. `id` is the business key, e.g. the token ID being minted. */
export interface MintMessage {
	readonly id: string;
	readonly recipient: `0x${string}`;
}

export type SubmissionStatus = "checkpointed" | "submitted" | "confirmed" | "reverted" | "unknown";

export interface StoredSubmission {
	readonly status: SubmissionStatus;
	readonly ref: SubmissionRef;
}

/** Back this with Postgres, DynamoDB, etc. Every write must be durable before it resolves. */
export interface SubmissionStore {
	/** Insert or merge by operationId: union the hashes and never downgrade the status. */
	checkpoint(ref: SubmissionRef): Promise<void>;
	setStatus(ref: SubmissionRef, status: SubmissionStatus): Promise<void>;
	find(operationId: string): Promise<StoredSubmission | undefined>;
	/** Called only when nothing was sent, so a redelivered message may send again. */
	forget(operationId: string): Promise<void>;
	unresolved(): Promise<readonly SubmissionRef[]>;
}

// ─── ChainCannon wiring ───

const MINT_CONTRACT = (process.env.MINT_CONTRACT ?? recipient) as `0x${string}`;

function mintRequest(message: MintMessage): TransactionRequest {
	const argument = message.recipient.slice(2).toLowerCase().padStart(64, "0");
	return {
		to: MINT_CONTRACT,
		data: `0x6a627842${argument}`, // mint(address)
		// A measured gas limit plus margin skips eth_estimateGas. Too low and the mint
		// reverts out of gas on chain, which still consumes the nonce.
		gas: 150_000n,
	};
}

export function createCannon(store: SubmissionStore): ChainCannon {
	const cannon = new ChainCannon({
		chainId,
		rpcEndpoints,
		wallets: [signerFromEnv("KEY_1", "1"), signerFromEnv("KEY_2", "2")],
		controlHooks: [
			{
				// Runs before every signed attempt (first broadcast and each fee bump) reaches an RPC,
				// inside the wallet's broadcast slot, so keep it fast. If it throws, that attempt is
				// not broadcast.
				async beforeBroadcast({ record }) {
					await store.checkpoint(record.ref);
				},
			},
		],
	});
	// Events cover every settlement, including late ones after a wait gave up (event.late).
	cannon.on("confirmed", (event) => store.setStatus(event.ref, "confirmed"));
	cannon.on("reverted", (event) => store.setStatus(event.ref, "reverted"));
	cannon.on("dropped", ({ failure }) => store.setStatus(failure.ref, "unknown"));
	return cannon;
}

// ─── Lifecycle: boot, handle, shut down ───

/** Reads receipts without broadcasting. A definite failure still needs message redelivery. */
async function reconcile(
	cannon: ChainCannon,
	store: SubmissionStore,
	ref: SubmissionRef,
): Promise<"ack" | "retry"> {
	try {
		const final = await cannon.waitForConfirmation(ref, { timeoutMs: 30_000 });
		await store.setStatus(final.ref, "confirmed");
		return "ack";
	} catch (error) {
		if (error instanceof SubmissionFailedError) return "retry";
		if (error instanceof TransactionRevertedError) {
			await store.setStatus(error.ref, "reverted");
			return "ack";
		}
		if (error instanceof SubmissionUnknownError) {
			await store.setStatus(error.ref, "unknown");
			return "ack";
		}
		throw error;
	}
}

async function reconcileMessage(
	cannon: ChainCannon,
	store: SubmissionStore,
	ref: SubmissionRef,
): Promise<"ack" | "retry"> {
	const decision = await reconcile(cannon, store, ref);
	// Only the handler can return retry to the queue; boot must preserve the row.
	if (decision === "retry") await store.forget(ref.operationId);
	return decision;
}

/** NestJS: call from onModuleInit, before the consumer starts. */
export async function boot(cannon: ChainCannon, store: SubmissionStore): Promise<void> {
	// Fails with UnreconciledWalletError if a wallet still has pending transactions from a
	// previous owner after trackingTimeoutMs. Alert and restart rather than sending around it.
	await cannon.init();
	// Keep definitely-failed checkpoint rows until handleMessage can request redelivery.
	const refs = await store.unresolved();
	for (let index = 0; index < refs.length; index += 100) {
		await Promise.all(refs.slice(index, index + 100).map((ref) => reconcile(cannon, store, ref)));
	}
}

export async function handleMessage(
	cannon: ChainCannon,
	store: SubmissionStore,
	message: MintMessage,
): Promise<"ack" | "retry"> {
	const existing = await store.find(message.id);
	if (existing) {
		// A retained failure can finish cleanup while this message waits. Never ack that failure.
		if (existing.status === "confirmed" || existing.status === "reverted") return "ack";
		return reconcileMessage(cannon, store, existing.ref);
	}
	try {
		const ref = await cannon.send(mintRequest(message), { operationId: message.id });
		await store.setStatus(ref, "submitted");
		return "ack";
	} catch (error) {
		if (error instanceof DuplicateOperationError) {
			// The earlier delivery owns this ID until a definite failure is reconciled.
			if (!error.ref) return "retry"; // Not signed yet; retry the same business ID later.
			await store.checkpoint(error.ref);
			return reconcileMessage(cannon, store, error.ref);
		}
		if (error instanceof SubmissionFailedError) {
			// No attempt could have been accepted; the nonce is or will be released.
			await store.forget(message.id);
			return "retry";
		}
		if (error instanceof SubmissionUnknownError) {
			// Possibly broadcast. Record it for reconciliation; do not send it again.
			await store.setStatus(error.ref, "unknown");
			return "ack";
		}
		throw error;
	}
}

/** NestJS: call from onApplicationShutdown, after the consumer stopped fetching. */
export async function shutdown(cannon: ChainCannon, store: SubmissionStore): Promise<void> {
	const result = await cannon.close({ mode: "drain", timeoutMs: 30_000 });
	for (const record of result.unresolved) await store.setStatus(record.ref, "unknown");
	for (const failure of result.cleanupErrors) console.error(failure.component, failure.cause);
}

// ─── Demo with an in-memory store (replace with a durable one) ───

const RANK: Record<SubmissionStatus, number> = {
	checkpointed: 0,
	submitted: 1,
	unknown: 2,
	confirmed: 3,
	reverted: 3,
};

class MemoryStore implements SubmissionStore {
	private readonly rows = new Map<string, StoredSubmission>();

	async checkpoint(ref: SubmissionRef): Promise<void> {
		this.write(ref, "checkpointed");
	}
	async setStatus(ref: SubmissionRef, status: SubmissionStatus): Promise<void> {
		this.write(ref, status);
	}
	async find(operationId: string): Promise<StoredSubmission | undefined> {
		return this.rows.get(operationId);
	}
	async forget(operationId: string): Promise<void> {
		this.rows.delete(operationId);
	}
	async unresolved(): Promise<readonly SubmissionRef[]> {
		return [...this.rows.values()].filter((row) => RANK[row.status] < 3).map((row) => row.ref);
	}
	private write(ref: SubmissionRef, status: SubmissionStatus): void {
		const previous = this.rows.get(ref.operationId);
		const hashes = [...new Set([...(previous?.ref.hashes ?? []), ...ref.hashes])];
		this.rows.set(ref.operationId, {
			status: previous && RANK[previous.status] > RANK[status] ? previous.status : status,
			ref: { ...ref, hashes },
		});
	}
}

export async function main(): Promise<void> {
	const store = new MemoryStore();
	const cannon = createCannon(store);
	await boot(cannon, store);
	try {
		for (let tokenId = 1; tokenId <= 10; tokenId++) {
			const message: MintMessage = { id: `mint-${tokenId}`, recipient };
			console.log(message.id, await handleMessage(cannon, store, message));
		}
	} finally {
		await shutdown(cannon, store);
	}
	console.log(await store.unresolved());
}

runIfMain(import.meta, main);
