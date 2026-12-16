import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type { ConfirmationObservation } from "../../src/interfaces/confirmation-tracker.js";
import type { InternalInclusionEvidence, Receipt } from "../../src/lifecycle-types.js";
import type { RpcBlock, RpcReadResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

function hash(index: number): Hash {
	return `0x${(index + 1).toString(16)}`;
}

function block(number: number, transactions: readonly Hash[] = []): RpcBlock {
	return {
		number,
		hash: `0x${number.toString(16)}`,
		timestampSeconds: number * 2,
		gasLimit: 30_000_000n,
		transactions,
	};
}

function receipt(transactionHash: Hash, height = 10): Receipt {
	return {
		transactionHash,
		blockNumber: height,
		blockHash: block(height).hash,
		status: 1,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	};
}

function inclusion(transactionHash: Hash): InternalInclusionEvidence {
	return {
		receipt: receipt(transactionHash),
		blockTimestampSeconds: 20,
		observedAtMs: 0,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
	};
}

function result<
	M extends "eth_getBlockByNumber" | "eth_getBlockReceipts" | "eth_getTransactionReceipt",
>(value: RpcReadResult<M>["value"]): RpcReadResult<M> {
	return { value, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 };
}

function setup(confirmations = 1, concurrency = 4) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const observations: ConfirmationObservation[] = [];
	const tracker = new DefaultConfirmationTracker({
		clock,
		rpc,
		confirmations,
		pollIntervalMs: 100,
		maxReadConcurrency: concurrency,
		readTimeoutMs: 10_000,
		onObservation: async (observation) => {
			observations.push(observation);
		},
	});
	return { clock, rpc, tracker, observations };
}

function track(
	tracker: DefaultConfirmationTracker,
	index: number,
	included = false,
	expired = false,
) {
	tracker.track({
		ref: fixtureRef({ operationId: `op-${index}`, hashes: [hash(index)] }),
		revision: 0,
		trackingDeadlineMs: 10_000,
		expired,
		...(included ? { inclusion: inclusion(hash(index)) } : {}),
	});
}

async function settle(): Promise<void> {
	for (let index = 0; index < 2_000; index++) await Promise.resolve();
}

describe("confirmation tracker review cases", () => {
	it("finalizes 80 families at one height with one batch and no per-hash reads", async () => {
		const { rpc, tracker, observations } = setup();
		const hashes = Array.from({ length: 80 }, (_, index) => hash(index));
		for (let index = 0; index < hashes.length; index++) track(tracker, index, true);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockReceipts", result(hashes.map((item) => receipt(item))));
		tracker.start();
		await settle();
		expect(observations.filter((item) => item.kind === "final")).toHaveLength(80);
		expect(rpc.reads.filter((read) => read.method === "eth_getBlockReceipts")).toHaveLength(1);
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(0);
		expect(rpc.reads).toHaveLength(4);
		await tracker.stop(fixtureControl());
	});

	it("bounds per-hash finality fallback after a partial batch", async () => {
		const { rpc, tracker, observations } = setup();
		const releases: Array<() => void> = [];
		let active = 0;
		let peak = 0;
		for (let index = 0; index < 24; index++) {
			track(tracker, index, true);
			rpc.enqueueReadStep("eth_getTransactionReceipt", async (input) => {
				active++;
				peak = Math.max(peak, active);
				await new Promise<void>((resolve) => releases.push(resolve));
				active--;
				return result(receipt(input.params[0]));
			});
		}
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockReceipts", result([]));
		tracker.start();
		await settle();
		expect(active).toBe(4);
		for (let completed = 0; completed < 24; completed += 4) {
			for (const release of releases.splice(0)) release();
			await settle();
		}
		expect(peak).toBe(4);
		expect(observations.filter((item) => item.kind === "final")).toHaveLength(24);
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(
			24,
		);
		await tracker.stop(fixtureControl());
	});

	it("bounds matched receipt fallback after a partial block batch", async () => {
		const { rpc, tracker, observations } = setup(2);
		const hashes = Array.from({ length: 24 }, (_, index) => hash(index));
		const releases: Array<() => void> = [];
		let active = 0;
		let peak = 0;
		for (let index = 0; index < hashes.length; index++) {
			track(tracker, index);
			rpc.enqueueReadStep("eth_getTransactionReceipt", async (input) => {
				active++;
				peak = Math.max(peak, active);
				await new Promise<void>((resolve) => releases.push(resolve));
				active--;
				return result(receipt(input.params[0]));
			});
		}
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10, hashes)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10, hashes)));
		rpc.enqueueRead("eth_getBlockReceipts", result([]));
		tracker.start();
		await settle();
		expect(active).toBe(4);
		for (let completed = 0; completed < hashes.length; completed += 4) {
			for (const release of releases.splice(0)) release();
			await settle();
		}
		expect(peak).toBe(4);
		expect(observations.filter((item) => item.kind === "included")).toHaveLength(24);
		expect(rpc.reads).toHaveLength(27);
		await tracker.stop(fixtureControl());
	});

	it("skips a lagging latest head without rescanning heights", async () => {
		const { clock, rpc, tracker } = setup();
		track(tracker, 0);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", result(block(9)));
		clock.advance(100);
		await settle();
		expect(rpc.reads.map((read) => read.params[0])).toEqual(["latest", 10, "latest"]);
		await tracker.stop(fixtureControl());
	});

	it("retries a null numbered block before declaring a missed range", async () => {
		const { clock, rpc, tracker } = setup();
		track(tracker, 0);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		tracker.start();
		await settle();
		for (let attempt = 0; attempt < 2; attempt++) {
			rpc.enqueueRead("eth_getBlockByNumber", result(block(11)));
			rpc.enqueueRead("eth_getBlockByNumber", result(null));
			clock.advance(100);
			await settle();
		}
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(0);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(11)));
		rpc.enqueueRead("eth_getBlockByNumber", result(null));
		rpc.enqueueRead("eth_getTransactionReceipt", result(null));
		clock.advance(100);
		await settle();
		expect(rpc.reads.filter((read) => read.method === "eth_getTransactionReceipt")).toHaveLength(1);
		expect(rpc.reads.filter((read) => read.params[0] === 11)).toHaveLength(3);
		await tracker.stop(fixtureControl());
	});

	it("recovers a null numbered block on the next sweep", async () => {
		const { clock, rpc, tracker } = setup();
		track(tracker, 0);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", result(block(11)));
		rpc.enqueueRead("eth_getBlockByNumber", result(null));
		clock.advance(100);
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", result(block(11)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(11)));
		clock.advance(100);
		await settle();
		expect(rpc.reads.map((read) => read.params[0])).toEqual([
			"latest",
			10,
			"latest",
			11,
			"latest",
			11,
		]);
		await tracker.stop(fixtureControl());
	});

	it("finds a late receipt for an already expired family", async () => {
		const { clock, rpc, tracker, observations } = setup();
		track(tracker, 0, false, true);
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		rpc.enqueueRead("eth_getTransactionReceipt", result(receipt(hash(0))));
		rpc.enqueueRead("eth_getBlockByNumber", result(block(10)));
		clock.advance(2_000);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		await tracker.stop(fixtureControl());
	});
});
