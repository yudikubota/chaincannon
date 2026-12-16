import {
	SubmissionFailedError,
	type SubmissionRef,
	SubmissionUnknownError,
} from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedReplacementEvent as ReplacementEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";
import type { Address, Hash } from "viem";
import { ChainCannonBench } from "../../src/chaincannon-bench.js";
import type { ChainCannonBenchConfig } from "../../src/types.js";

const ADDRESS = "0x1111111111111111111111111111111111111111" as Address;
export const REQUEST = { to: "0x2222222222222222222222222222222222222222" as Address };
const ENDPOINT = "https://user:pass@rpc.example/private?token=secret-token";
type Settlement = "automatic" | "manual" | "dropped" | "blocked";

export function testConfig(
	overrides: Partial<ChainCannonBenchConfig> = {},
): ChainCannonBenchConfig {
	return {
		chainId: 1,
		wallets: [{ address: ADDRESS, sign: async () => "0x1234" }],
		rpcEndpoints: [{ endpointId: "test", url: "https://rpc.example/private?token=secret-token" }],
		...overrides,
	};
}

function hash(index: number): Hash {
	return `0x${index.toString(16).padStart(64, "0")}`;
}

export class FakeBench extends ChainCannonBench {
	readonly entries = new Map<string, TransactionLogEntry>();
	readonly submissionSignals: AbortSignal[] = [];
	initializations = 0;
	private nextHash = 1;
	private settlement: Settlement;
	private readonly submissionDelayMs: number;
	private readonly confirmationBlocks: number;
	private readonly waiters = new Map<string, (event: FinalReceiptEvent) => void>();
	private readonly settled = new Map<string, FinalReceiptEvent>();

	constructor(
		options: Partial<ChainCannonBenchConfig> & {
			settlement?: Settlement;
			submissionDelayMs?: number;
			confirmationBlocks?: number;
		} = {},
	) {
		const { settlement, submissionDelayMs, confirmationBlocks, ...config } = options;
		super(testConfig(config));
		this.settlement = settlement ?? "automatic";
		this.submissionDelayMs = submissionDelayMs ?? 0;
		this.confirmationBlocks = confirmationBlocks ?? 1;
	}

	override async init(): Promise<void> {
		this.initializations++;
	}

	override async submitFactory(
		input: Parameters<ChainCannonBench["submitFactory"]>[0],
	): Promise<SubmissionRef> {
		this.submissionSignals.push(input.signal ?? new AbortController().signal);
		if (this.submissionDelayMs > 0)
			await new Promise((resolve) => setTimeout(resolve, this.submissionDelayMs));
		if (this.settlement === "blocked") {
			await new Promise<void>((resolve) => {
				if (input.signal?.aborted) return resolve();
				input.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			throw new SubmissionFailedError({
				outcome: "not-submitted",
				operationId: input.operationId ?? "unknown",
				stage: "admission",
				category: "cancelled",
				message: "cancelled",
			});
		}
		const operationId = input.operationId ?? "unknown";
		await input.factory({
			operationId,
			wallet: { chainId: 1, address: ADDRESS },
			control: { signal: input.signal ?? new AbortController().signal, deadlineMs: 10_000 },
		});
		const txHash = hash(this.nextHash++);
		const ref: SubmissionRef = {
			operationId,
			chainId: 1,
			wallet: ADDRESS,
			nonce: this.entries.size,
			hashes: [txHash],
		};
		const entry: TransactionLogEntry = {
			operationId,
			runId: input.runId,
			revision: 1,
			phase: "broadcast",
			broadcastInvocationCount: 1,
			wallet: { chainId: 1, address: ADDRESS },
			ref,
			attempts: [
				{
					hash: txHash,
					fees: { type: "legacy", gasPrice: 1n },
					createdAtEpochMs: 1,
					state: "accepted",
					endpoint: { endpointId: "test", endpointLabel: ENDPOINT },
				},
			],
			createdAtEpochMs: 1,
			updatedAtEpochMs: 2,
			firstBroadcastAtEpochMs: 1,
			timing: { createdAtEpochMs: 1, firstBroadcastAtEpochMs: 1 },
		};
		this.entries.set(operationId, entry);
		this.onTxSubmitted(entry, 1);
		if (this.settlement === "automatic") this.confirm(operationId);
		if (this.settlement === "dropped") {
			this.onTxDropped(
				entry,
				new SubmissionUnknownError({
					outcome: "unknown",
					ref,
					reason: "tracking-deadline",
				}),
			);
		}
		return ref;
	}

	override waitForConfirmation(ref: SubmissionRef): Promise<FinalReceiptEvent> {
		const settled = this.settled.get(ref.operationId);
		if (settled) return Promise.resolve(settled);
		if (this.settlement === "dropped") {
			return Promise.reject(
				new SubmissionUnknownError({
					outcome: "unknown",
					ref,
					reason: "tracking-deadline",
				}),
			);
		}
		return new Promise((resolve) => this.waiters.set(ref.operationId, resolve));
	}

	firstEntry(): TransactionLogEntry {
		const entry = this.entries.values().next().value;
		if (!entry) throw new Error("No submitted entry");
		return entry;
	}

	confirmAll(): void {
		for (const operationId of this.entries.keys()) this.confirm(operationId);
	}

	confirm(operationId: string, late = false): void {
		const entry = this.entries.get(operationId);
		if (!entry?.ref) throw new Error("No submitted entry");
		const txHash = entry.ref.hashes.at(-1);
		if (!txHash) throw new Error("No transaction hash");
		const event: FinalReceiptEvent = {
			operationId,
			revision: entry.revision,
			ref: entry.ref,
			hash: txHash,
			late,
			runId: entry.runId,
			finality: {
				endpointId: "test",
				endpointLabel: ENDPOINT,
				observedAtEpochMs: 5,
				blockTimestampSeconds: 1_700_000_000,
				receipt: {
					transactionHash: txHash,
					blockNumber: 1,
					blockHash: hash(9_000),
					status: 1,
					gasUsed: 21_000n,
					effectiveGasPrice: 1n,
				},
				canonicalBlockHash: hash(9_000),
				observedHead: {
					number: this.confirmationBlocks,
					hash: hash(9_000 + this.confirmationBlocks - 1),
					timestampSeconds: 1_700_000_000 + 12 * (this.confirmationBlocks - 1),
					gasLimit: 30_000_000n,
				},
				confirmations: this.confirmationBlocks,
			},
			latency: {
				submissionLatencyMs: 1,
				inclusionLatencyMs: 2,
				finalityLatencyMs: 1,
				endToEndLatencyMs: 4,
			},
		};
		this.onTxConfirmed(entry, event);
		this.settled.set(operationId, event);
		this.waiters.get(operationId)?.(event);
		this.waiters.delete(operationId);
	}

	replace(operationId: string): void {
		const previous = this.entries.get(operationId);
		if (!previous?.ref) throw new Error("No submitted entry");
		const txHash = hash(this.nextHash++);
		const nextRef = { ...previous.ref, hashes: [...previous.ref.hashes, txHash] };
		const next: TransactionLogEntry = {
			...previous,
			revision: previous.revision + 1,
			ref: nextRef,
			attempts: [
				...previous.attempts,
				{
					hash: txHash,
					fees: { type: "legacy", gasPrice: 2n } as const,
					createdAtEpochMs: 3,
					state: "accepted" as const,
					endpoint: { endpointId: "test", endpointLabel: ENDPOINT },
				},
			],
		};
		const event: ReplacementEvent = {
			operationId,
			revision: next.revision,
			ref: nextRef,
			hash: txHash,
			previousHash: previous.ref.hashes[0] ?? txHash,
			reason: "fee-bump",
			late: false,
			runId: next.runId,
		};
		this.entries.set(operationId, next);
		this.onTxReplaced(next, event);
	}

	async waitForOperations(count: number): Promise<void> {
		for (let tries = 0; tries < 100; tries++) {
			if (this.submissionSignals.length >= count) return;
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		throw new Error("Timed out waiting for submissions");
	}
}
