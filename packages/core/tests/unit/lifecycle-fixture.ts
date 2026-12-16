import type { Hash } from "viem";
import { vi } from "vitest";
import type { AdvancedChainCannonConfig } from "../../src/advanced-config.js";
import type { BroadcastEngine } from "../../src/interfaces/broadcast-engine.js";
import type {
	ConfirmationObservation,
	ConfirmationTracker,
	ConfirmationTrackerOptions,
	TrackOperation,
} from "../../src/interfaces/confirmation-tracker.js";
import type { NonceLedger } from "../../src/interfaces/nonce-ledger.js";
import type {
	TransactionPreparer,
	WalletSigner,
} from "../../src/interfaces/transaction-preparer.js";
import { AdvancedChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	InternalSignedAttempt,
} from "../../src/lifecycle-types.js";
import type { BroadcastInput, BroadcastResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeContractError } from "../support/fake-errors.js";
import { createNonceLedgerFake } from "../support/fake-ledger-store.js";
import {
	createBroadcastEngineFake,
	createConfirmationTrackerFake,
	createTransactionPreparerFake,
	createWalletSignerFake,
} from "../support/fake-pipeline.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import {
	fixtureAttempt,
	fixtureIntent,
	fixtureQuote,
	fixtureReservation,
	fixtureWalletSnapshot,
	TEST_ADDRESS,
	TEST_DESTINATION,
} from "../support/reliability-fixtures.js";

export const REQUEST = { to: TEST_DESTINATION, value: 0n } as const;

export interface LifecycleFixture {
	cannon: AdvancedChainCannon;
	clock: FakeClock;
	ledger: NonceLedger;
	preparer: TransactionPreparer;
	broadcaster: BroadcastEngine;
	tracker: ConfirmationTracker;
	rpc: FakeRpcExecutor;
	tracked: Map<string, TrackOperation>;
	diagnostic: NonNullable<AdvancedChainCannonConfig["diagnostic"]>;
	signer: WalletSigner;
	config: AdvancedChainCannonConfig;
	accepted(input: BroadcastInput): Promise<BroadcastResult>;
	observe(observation: ConfirmationObservation): Promise<void>;
	tracking(operationId: string): TrackOperation;
	confirm(operationId: string): Promise<void>;
	expire(operationId: string): Promise<void>;
}

export function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

export async function flush(): Promise<void> {
	for (let index = 0; index < 100; index++) await Promise.resolve();
}

export function inclusion(hash: Hash, now = 0): InternalInclusionEvidence {
	return {
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
		observedAtMs: now,
		blockTimestampSeconds: 1_700_000_001,
		receipt: {
			transactionHash: hash,
			blockNumber: 10,
			blockHash: "0xdef",
			status: 1,
			gasUsed: 21_000n,
			effectiveGasPrice: 1n,
		},
	};
}

export function finality(hash: Hash, now = 0): InternalFinalityEvidence {
	return {
		...inclusion(hash, now),
		canonicalBlockHash: "0xdef",
		confirmations: 1,
		observedHead: {
			number: 10,
			hash: "0xdef",
			timestampSeconds: 1_700_000_001,
			gasLimit: 30_000_000n,
		},
	};
}

export function lifecycleFixture(
	overrides: Partial<AdvancedChainCannonConfig> = {},
): LifecycleFixture {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const tracked = new Map<string, TrackOperation>();
	let trackerOptions: ConfirmationTrackerOptions | undefined;
	let nextNonce = 0;
	let nextHash = 1;
	let invocationCount = 0;
	const reusable: number[] = [];
	const signer = createWalletSignerFake(TEST_ADDRESS, { sign: async () => "0x1234" });
	const ledger = createNonceLedgerFake({
		initialize: async (input) => fixtureWalletSnapshot({ wallet: input.wallet }),
		reserve: async (input) =>
			fixtureReservation({
				...input.wallet,
				operationId: input.operationId,
				reservationId: `reservation-${input.operationId}`,
				nonce: reusable.shift() ?? nextNonce++,
			}),
		commit: async () => {},
		recordBroadcastResult: async () => {},
		releaseUnbroadcast: async ({ reservation }) => {
			reusable.push(reservation.nonce);
			reusable.sort((a, b) => a - b);
		},
		markIncluded: async () => {},
		reopen: async () => {},
		settle: async () => {},
		quarantine: async () => {},
		snapshot: (wallet) => fixtureWalletSnapshot({ wallet, nextNonce }),
	});
	const preparer = createTransactionPreparerFake({
		quote: async (input) =>
			fixtureQuote({
				operationId: input.operationId,
				intent: fixtureIntent({
					...input.wallet,
					...input.request,
					fees: { type: "legacy", gasPrice: 1n },
				}),
				quote: {
					...fixtureQuote().quote,
					quotedAtMs: clock.now(),
					expiresAtMs: clock.now() + 2_000,
				},
			}),
		prepare: async ({ quoted, reservation }) =>
			attempt({
				transaction: { ...quoted.intent, nonce: reservation.nonce },
			}),
		prepareReplacement: async ({ quoted, reservation, replacementsCreated }) =>
			attempt({
				transaction: { ...quoted.intent, nonce: reservation.nonce },
				attemptIndex: replacementsCreated + 1,
			}),
	});
	function attempt(partial: Partial<InternalSignedAttempt>): InternalSignedAttempt {
		const hash: Hash = `0x${(nextHash++).toString(16).padStart(64, "0")}`;
		return fixtureAttempt({ ...partial, hash, serialized: hash, createdAtMs: clock.now() });
	}
	async function accepted(input: BroadcastInput): Promise<BroadcastResult> {
		const invocation = {
			hash: input.attempt.hash,
			invocationId: `invoke-${++invocationCount}`,
			invokedAtMs: clock.now(),
			endpointId: "fake-rpc",
			endpointLabel: "https://fake.invalid",
		};
		await input.beforeInvoke(invocation);
		input.onInvoked?.(invocation);
		const evidence = { ...invocation, kind: "accepted", via: "hash" } as const;
		await input.onEvidence(evidence);
		return { outcome: "accepted", hash: input.attempt.hash, evidence: [evidence] };
	}
	const broadcaster = createBroadcastEngineFake({ broadcast: accepted });
	const tracker = createConfirmationTrackerFake({
		start: () => {},
		track: (input) => {
			tracked.set(input.ref.operationId, input);
		},
		untrack: ({ operationId }) => {
			tracked.delete(operationId);
		},
		stop: async () => {},
	});
	for (let index = 0; index < 100; index++)
		rpc.enqueueRead("eth_getBalance", {
			value: 10n ** 30n,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake.invalid",
			observedAtMs: 0,
		});
	const diagnostic = vi.fn();
	const config: AdvancedChainCannonConfig = {
		chainId: 1,
		wallets: [signer],
		rpcEndpoints: [{ endpointId: "fake-rpc", url: "https://fake.invalid" }],
		clock,
		diagnostic,
		...overrides,
		components: {
			rpc: () => rpc,
			nonceLedger: () => ledger,
			preparer: () => preparer,
			broadcaster: () => broadcaster,
			tracker: (options) => {
				trackerOptions = options;
				return tracker;
			},
			...overrides.components,
		},
	};
	const cannon = new AdvancedChainCannon(config);
	async function observe(observation: ConfirmationObservation): Promise<void> {
		if (!trackerOptions) throw new FakeContractError("tracker not initialized");
		await trackerOptions.onObservation(observation);
	}
	function tracking(operationId: string): TrackOperation {
		const input = tracked.get(operationId);
		if (!input) throw new FakeContractError(`not tracked: ${operationId}`);
		return input;
	}
	async function confirm(operationId: string): Promise<void> {
		let current = tracking(operationId);
		const hash = current.ref.hashes[0];
		await observe({
			kind: "included",
			operationId,
			expectedRevision: current.revision,
			hash,
			evidence: inclusion(hash, clock.now()),
		});
		current = tracking(operationId);
		await observe({
			kind: "final",
			operationId,
			expectedRevision: current.revision,
			hash,
			evidence: finality(hash, clock.now()),
		});
	}
	async function expire(operationId: string): Promise<void> {
		const current = tracking(operationId);
		await observe({
			kind: "expired",
			operationId,
			expectedRevision: current.revision,
			ref: current.ref,
		});
	}
	return {
		cannon,
		clock,
		ledger,
		preparer,
		broadcaster,
		tracker,
		rpc,
		tracked,
		diagnostic,
		signer,
		config,
		accepted,
		observe,
		tracking,
		confirm,
		expire,
	};
}
