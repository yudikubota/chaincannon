import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type { RpcBlock, RpcReadResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const HASH = "0xa1" as const satisfies Hash;

function block(number: number): RpcBlock {
	return {
		number,
		hash: `0x${number.toString(16)}`,
		timestampSeconds: number * 2,
		gasLimit: 30_000_000n,
		transactions: [],
	};
}

function blockResult(value: RpcBlock): RpcReadResult<"eth_getBlockByNumber"> {
	return { value, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 2_000; index++) await Promise.resolve();
}

function setup(maxReadConcurrency: number) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const tracker = new DefaultConfirmationTracker({
		clock,
		rpc,
		confirmations: 1,
		pollIntervalMs: 100,
		maxReadConcurrency,
		readTimeoutMs: 50,
		onObservation: async () => {},
	});
	tracker.track({
		ref: fixtureRef({ operationId: "op-0", hashes: [HASH] }),
		revision: 0,
		trackingDeadlineMs: 100_000,
		expired: false,
	});
	return { clock, rpc, tracker };
}

describe("DefaultConfirmationTracker catch-up throughput", () => {
	it("reads the blocks of a multi-block gap concurrently", async () => {
		const { clock, rpc, tracker } = setup(4);
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(13)));
		const releases: Array<() => void> = [];
		let started = 0;
		for (const height of [11, 12, 13]) {
			rpc.enqueueReadStep("eth_getBlockByNumber", async () => {
				started++;
				await new Promise<void>((resolve) => releases.push(resolve));
				return blockResult(block(height));
			});
		}
		clock.advance(100);
		await settle();
		expect(started).toBe(3);
		for (const release of releases.splice(0)) release();
		await settle();
		const readsBefore = rpc.reads.length;
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(13)));
		clock.advance(100);
		await settle();
		// The next sweep only re-reads the head: heights 11-13 were fully scanned.
		expect(rpc.reads.length - readsBefore).toBe(1);
		await tracker.stop(fixtureControl());
	});

	it("queues reads beyond the concurrency cap instead of dropping them", async () => {
		const { clock, rpc, tracker } = setup(1);
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(10)));
		tracker.start();
		await settle();
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(13)));
		for (const height of [11, 12, 13]) {
			rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(height)));
		}
		clock.advance(100);
		await settle();
		const readsBefore = rpc.reads.length;
		rpc.enqueueRead("eth_getBlockByNumber", blockResult(block(13)));
		clock.advance(100);
		await settle();
		expect(rpc.reads.length - readsBefore).toBe(1);
		await tracker.stop(fixtureControl());
	});
});
