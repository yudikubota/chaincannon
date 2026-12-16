import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { ConfirmationReader } from "../../src/defaults/confirmation-read.js";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type { ConfirmationObservation } from "../../src/interfaces/confirmation-tracker.js";
import type { Receipt } from "../../src/lifecycle-types.js";
import type { RpcBlock, RpcReadInput, RpcReadResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeScriptExhaustedError } from "../support/fake-errors.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const HASH = "0xa1" as const satisfies Hash;

function block(number: number, hashes: readonly Hash[] = []): RpcBlock {
	return {
		number,
		hash: `0x${number.toString(16)}`,
		timestampSeconds: number * 2,
		gasLimit: 30_000_000n,
		transactions: hashes,
	};
}

function receipt(height: number): Receipt {
	return {
		transactionHash: HASH,
		blockNumber: height,
		blockHash: block(height).hash,
		status: 1,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	};
}

function blockResult(value: RpcBlock): RpcReadResult<"eth_getBlockByNumber"> {
	return { value, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 };
}

function receiptResult(value: Receipt | null): RpcReadResult<"eth_getTransactionReceipt"> {
	return { value, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 2_000; index++) await Promise.resolve();
}

function setup(maxReadConcurrency = 4) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const observations: ConfirmationObservation[] = [];
	const tracker = new DefaultConfirmationTracker({
		clock,
		rpc,
		confirmations: 50,
		pollIntervalMs: 100,
		maxReadConcurrency,
		readTimeoutMs: 50,
		onObservation: async (observation) => {
			observations.push(observation);
		},
	});
	tracker.track({
		ref: fixtureRef({ operationId: "op-0", hashes: [HASH] }),
		revision: 0,
		trackingDeadlineMs: 100_000,
		expired: false,
	});
	return { clock, rpc, tracker, observations };
}

function numberedReads(rpc: FakeRpcExecutor): number[] {
	return rpc.reads
		.filter((read) => read.method === "eth_getBlockByNumber")
		.map((read) => read.params[0])
		.filter((height): height is number => typeof height === "number");
}

describe("DefaultConfirmationTracker scan collisions", () => {
	it("re-scans a height whose match was skipped because its family was busy", async () => {
		const { clock, rpc, tracker, observations } = setup();
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(11, [HASH])));
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(11, [HASH])));
		let release!: (result: RpcReadResult<"eth_getTransactionReceipt">) => void;
		rpc.enqueueReadStep(
			"eth_getTransactionReceipt",
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		// The initial receipt lookup is now due and holds the family while the scan meets its hash.
		clock.advance(2_000);
		await settle();
		release(receiptResult(null));
		await settle();
		expect(observations).toEqual([]);
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(11, [HASH])));
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(11, [HASH])));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(11)));
		clock.advance(100);
		await settle();
		expect(numberedReads(rpc).filter((height) => height === 11)).toHaveLength(2);
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		await tracker.stop(fixtureControl());
	});
});

describe("DefaultConfirmationTracker failed scan heights", () => {
	interface ChainState {
		head: number;
		readonly failing: Set<number>;
	}

	function serveBlocks(rpc: FakeRpcExecutor, state: ChainState): void {
		const serve = async (input: RpcReadInput<"eth_getBlockByNumber">) => {
			const height = input.params[0];
			if (height === "latest") return blockResult(block(state.head));
			for (let tick = 0; tick < 50; tick++) await Promise.resolve();
			if (state.failing.has(height)) throw new FakeScriptExhaustedError("height");
			return blockResult(block(height, height === 13 ? [HASH] : []));
		};
		for (let index = 0; index < 200; index++) rpc.enqueueReadStep("eth_getBlockByNumber", serve);
	}

	it("stops launching heights past the first failure and re-reads the rest next sweep", async () => {
		const { clock, rpc, tracker, observations } = setup(4);
		const state: ChainState = { head: 10, failing: new Set() };
		serveBlocks(rpc, state);
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(null));
		tracker.start();
		await settle();
		rpc.reads.length = 0;
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(13)));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(13)));
		state.head = 20;
		state.failing.add(11);
		clock.advance(100);
		await settle();
		// Only the first window (11-14) was launched before the failure was seen.
		expect(Math.max(...numberedReads(rpc))).toBeLessThanOrEqual(14);
		state.failing.clear();
		rpc.reads.length = 0;
		clock.advance(100);
		await settle();
		expect(numberedReads(rpc)).toContain(11);
		expect(numberedReads(rpc)).toContain(20);
		expect(observations.filter((item) => item.kind === "included")).toHaveLength(1);
		await tracker.stop(fixtureControl());
	});
});

describe("ConfirmationReader abortAll", () => {
	it("wakes readers queued behind the concurrency cap without issuing their reads", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const stop = new AbortController();
		const reader = new ConfirmationReader(
			{
				clock,
				rpc,
				confirmations: 1,
				pollIntervalMs: 100,
				maxReadConcurrency: 1,
				readTimeoutMs: 50_000,
				onObservation: async () => {},
			},
			stop.signal,
		);
		rpc.enqueueReadStep(
			"eth_getBlockByNumber",
			(input) =>
				new Promise((_resolve, reject) => {
					input.control.signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		);
		const first = reader.block(1, "latest");
		const queued = reader.block(1, "latest");
		await settle();
		expect(rpc.reads).toHaveLength(1);
		reader.abortAll();
		await expect(queued).resolves.toBeUndefined();
		await expect(first).resolves.toBeUndefined();
		expect(rpc.reads).toHaveLength(1);
	});
});
