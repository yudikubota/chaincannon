import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type { ConfirmationObservation } from "../../src/interfaces/confirmation-tracker.js";
import type { Receipt } from "../../src/lifecycle-types.js";
import type { RpcBlock, RpcReadResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const FIRST = "0xaaa" as Hash;
const SECOND = "0xbbb" as Hash;

function block(number: number, hashes: readonly Hash[] = []): RpcBlock {
	return {
		number,
		hash: `0x${number.toString(16)}`,
		timestampSeconds: number * 2,
		gasLimit: 30_000_000n,
		transactions: hashes,
	};
}

function receipt(hash: Hash, height: number): Receipt {
	return {
		transactionHash: hash,
		blockNumber: height,
		blockHash: block(height).hash,
		status: 1,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	};
}

function queueBlock(rpc: FakeRpcExecutor, value: RpcBlock | null): void {
	rpc.enqueueRead("eth_getBlockByNumber", {
		value,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
		observedAtMs: 0,
	});
}

function queueReceipt(rpc: FakeRpcExecutor, value: Receipt | null): void {
	rpc.enqueueRead("eth_getTransactionReceipt", {
		value,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
		observedAtMs: 0,
	});
}

function queueBatch(rpc: FakeRpcExecutor, values: readonly Receipt[]): void {
	rpc.enqueueRead("eth_getBlockReceipts", {
		value: values,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
		observedAtMs: 0,
	});
}

function setup(confirmations = 2, maxReadConcurrency = 16) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const observations: ConfirmationObservation[] = [];
	const tracker = new DefaultConfirmationTracker({
		rpc,
		clock,
		confirmations,
		pollIntervalMs: 100,
		maxReadConcurrency,
		readTimeoutMs: 50,
		onObservation: async (observation) => {
			observations.push(observation);
		},
	});
	return { clock, rpc, tracker, observations };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 400; index++) await Promise.resolve();
}

async function next(clock: FakeClock, durationMs = 100): Promise<void> {
	clock.advance(durationMs);
	await settle();
}

describe("DefaultConfirmationTracker block matching", () => {
	it("uses one receipt read for a matched transaction", async () => {
		const { rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST]));
		queueBlock(rpc, block(10, [FIRST]));
		queueReceipt(rpc, receipt(FIRST, 10));
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 4,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		expect(observations[0]).toMatchObject({ hash: FIRST, expectedRevision: 4 });
		expect(rpc.reads.map((read) => read.method)).toEqual([
			"eth_getBlockByNumber",
			"eth_getBlockByNumber",
			"eth_getTransactionReceipt",
		]);
		await tracker.stop(fixtureControl());
	});
	it("uses a complete block receipt batch for several matches", async () => {
		const { rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST, SECOND]));
		queueBlock(rpc, block(10, [FIRST, SECOND]));
		queueBatch(rpc, [receipt(FIRST, 10), receipt(SECOND, 10)]);
		tracker.track({
			ref: fixtureRef({ operationId: "first", hashes: [FIRST] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.track({
			ref: fixtureRef({ operationId: "second", hashes: [SECOND] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["included", "included"]);
		expect(rpc.reads.filter((read) => read.method === "eth_getBlockReceipts")).toHaveLength(1);
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(0);
		await tracker.stop(fixtureControl());
	});
	it("keeps a missing matched receipt pending and fetches it on a later block", async () => {
		const { clock, rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST]));
		queueBlock(rpc, block(10, [FIRST]));
		queueReceipt(rpc, null);
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		expect(observations).toEqual([]);
		queueBlock(rpc, block(11, [FIRST]));
		queueBlock(rpc, block(11, [FIRST]));
		queueReceipt(rpc, receipt(FIRST, 11));
		await next(clock);
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		await tracker.stop(fixtureControl());
	});
	it("rejects a partial batch and fetches each matched hash", async () => {
		const { rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST, SECOND]));
		queueBlock(rpc, block(10, [FIRST, SECOND]));
		queueBatch(rpc, [receipt(FIRST, 10)]);
		queueReceipt(rpc, receipt(FIRST, 10));
		queueReceipt(rpc, null);
		tracker.track({
			ref: fixtureRef({ operationId: "first", hashes: [FIRST] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.track({
			ref: fixtureRef({ operationId: "second", hashes: [SECOND] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		expect(observations).toMatchObject([{ kind: "included", hash: FIRST }]);
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(2);
		await tracker.stop(fixtureControl());
	});
	it("does not start back-to-back sweeps under continuous tracks", async () => {
		const { rpc, tracker } = setup();
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, null);
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		for (let index = 1; index <= 20; index++) {
			tracker.track({
				ref: fixtureRef({ hashes: [FIRST] }),
				revision: index,
				trackingDeadlineMs: 1_000,
				expired: false,
			});
		}
		await settle();
		expect(rpc.reads.filter((read) => read.method === "eth_getBlockByNumber")).toHaveLength(2);
		await tracker.stop(fixtureControl());
	});

	it("suppresses duplicate inclusion observations on later sweeps", async () => {
		const { clock, rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST]));
		queueBlock(rpc, block(10, [FIRST]));
		queueReceipt(rpc, receipt(FIRST, 10));
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		queueBlock(rpc, block(10, [FIRST]));
		await next(clock);
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		await tracker.stop(fixtureControl());
	});

	it("ignores a stale match when track changes revision during its receipt read", async () => {
		const { rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [FIRST]));
		queueBlock(rpc, block(10, [FIRST]));
		let finish!: (result: RpcReadResult<"eth_getTransactionReceipt">) => void;
		rpc.enqueueReadStep(
			"eth_getTransactionReceipt",
			async () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		queueReceipt(rpc, null);
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 1,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		tracker.start();
		await settle();
		tracker.track({
			ref: fixtureRef({ hashes: [FIRST] }),
			revision: 2,
			trackingDeadlineMs: 1_000,
			expired: false,
		});
		finish({
			value: receipt(FIRST, 10),
			endpointId: "rpc-1",
			endpointLabel: "rpc-1",
			observedAtMs: 0,
		});
		await settle();
		expect(observations).toEqual([]);
		await tracker.stop(fixtureControl());
	});

	it("keeps steady-state calls proportional to blocks rather than families", async () => {
		const { clock, rpc, tracker } = setup(2);
		const familyCount = 80;
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		for (let index = 0; index < familyCount; index++) {
			const hash = `0x${(index + 1).toString(16)}` as Hash;
			queueReceipt(rpc, null);
			tracker.track({
				ref: fixtureRef({ operationId: `op-${index}`, hashes: [hash] }),
				revision: 0,
				trackingDeadlineMs: 10_000,
				expired: false,
			});
		}
		tracker.start();
		await settle();
		expect(rpc.reads.length).toBe(2);
		queueBlock(rpc, block(10));
		await next(clock, 2_000);
		const warmupCalls = rpc.reads.length;
		expect(warmupCalls).toBe(familyCount + 3);
		queueBlock(rpc, block(10));
		await next(clock);
		queueBlock(rpc, block(11));
		queueBlock(rpc, block(11));
		await next(clock);
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(12));
		await next(clock);
		expect(rpc.reads.length - warmupCalls).toBe(5);
		await tracker.stop(fixtureControl());
	});
});
