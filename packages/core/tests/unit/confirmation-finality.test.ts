import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type { ConfirmationObservation } from "../../src/interfaces/confirmation-tracker.js";
import type { InternalInclusionEvidence, Receipt } from "../../src/lifecycle-types.js";
import type { RpcBlock } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeScriptExhaustedError } from "../support/fake-errors.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const HASH = "0xabc" as Hash;
const OTHER = "0xdef" as Hash;

function block(number: number, hash: Hash = `0x${number.toString(16)}`): RpcBlock {
	return { number, hash, timestampSeconds: number * 2, gasLimit: 30_000_000n, transactions: [] };
}

function receipt(hash = HASH, height = 10): Receipt {
	return {
		transactionHash: hash,
		blockNumber: height,
		blockHash: block(height).hash,
		status: 1,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	};
}

function inclusion(hash = HASH, height = 10): InternalInclusionEvidence {
	return {
		receipt: receipt(hash, height),
		blockTimestampSeconds: height * 2,
		observedAtMs: 0,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
	};
}

function queueBlock(rpc: FakeRpcExecutor, value: RpcBlock): void {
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

function setup(confirmations = 2, deadlineMs = 1_000) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const observations: ConfirmationObservation[] = [];
	const tracker = new DefaultConfirmationTracker({
		clock,
		rpc,
		confirmations,
		pollIntervalMs: 100,
		maxReadConcurrency: 4,
		readTimeoutMs: 50,
		onObservation: async (observation) => {
			observations.push(observation);
		},
	});
	tracker.track({
		ref: fixtureRef({ hashes: [HASH] }),
		revision: 0,
		trackingDeadlineMs: deadlineMs,
		expired: false,
		inclusion: inclusion(),
	});
	return { clock, rpc, tracker, observations };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 400; index++) await Promise.resolve();
}

describe("DefaultConfirmationTracker finality", () => {
	it("re-reads one canonical block per shared inclusion height", async () => {
		const { rpc, tracker, observations } = setup(1);
		tracker.track({
			ref: fixtureRef({ operationId: "other", hashes: [OTHER] }),
			revision: 0,
			trackingDeadlineMs: 1_000,
			expired: false,
			inclusion: inclusion(OTHER),
		});
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		queueReceipt(rpc, receipt(OTHER));
		tracker.start();
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["final", "final"]);
		expect(
			rpc.reads.filter((read) => read.method === "eth_getBlockByNumber" && read.params[0] === 10),
		).toHaveLength(2);
		await tracker.stop(fixtureControl());
	});

	it("does not treat one null receipt as a reorg", async () => {
		const { clock, rpc, tracker, observations } = setup(1);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, null);
		tracker.start();
		await settle();
		expect(observations).toEqual([]);
		queueBlock(rpc, block(11));
		queueBlock(rpc, block(11));
		queueBlock(rpc, block(10, "0xdead"));
		queueReceipt(rpc, null);
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["reorg"]);
		await tracker.stop(fixtureControl());
	});

	it("restarts depth when the receipt moves at finality", async () => {
		const { clock, rpc, tracker, observations } = setup(2);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		tracker.start();
		await settle();
		queueBlock(rpc, block(11));
		queueBlock(rpc, block(11));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt(HASH, 11));
		queueBlock(rpc, block(11));
		clock.advance(100);
		await settle();
		expect(observations[0]).toMatchObject({
			kind: "reorg",
			current: { receipt: { blockNumber: 11 } },
		});
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(11));
		queueReceipt(rpc, receipt(HASH, 11));
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["reorg", "final"]);
		await tracker.stop(fixtureControl());
	});

	it("retries after a failed canonical block read", async () => {
		const { clock, rpc, tracker, observations } = setup(1);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		rpc.enqueueReadError("eth_getBlockByNumber", new FakeScriptExhaustedError("canonical"));
		tracker.start();
		await settle();
		expect(observations).toEqual([]);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["final"]);
		await tracker.stop(fixtureControl());
	});

	it("leaves inclusion pending when the head read fails", async () => {
		const { clock, rpc, tracker, observations } = setup(1);
		rpc.enqueueReadError("eth_getBlockByNumber", new FakeScriptExhaustedError("head"));
		tracker.start();
		await settle();
		expect(observations).toEqual([]);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["final"]);
		await tracker.stop(fixtureControl());
	});

	it("re-emits finality after a higher revision re-tracks the family", async () => {
		const { clock, rpc, tracker, observations } = setup(1);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		tracker.start();
		await settle();
		tracker.track({
			ref: fixtureRef({ hashes: [HASH] }),
			revision: 1,
			trackingDeadlineMs: 1_000,
			expired: false,
			inclusion: inclusion(),
		});
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.expectedRevision)).toEqual([0, 1]);
		await tracker.stop(fixtureControl());
	});

	it("expires an included family at its deadline without finalizing early", async () => {
		const { clock, rpc, tracker, observations } = setup(3, 50);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		tracker.start();
		await settle();
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		queueBlock(rpc, block(10));
		clock.advance(50);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["expired"]);
		await tracker.stop(fixtureControl());
	});

	it("finalizes a deep receipt found by the deadline reconciliation", async () => {
		const { rpc, tracker, observations } = setup(2, 0);
		tracker.track({
			ref: fixtureRef({ hashes: [HASH] }),
			revision: 1,
			trackingDeadlineMs: 0,
			expired: false,
		});
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(12));
		queueReceipt(rpc, receipt());
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, receipt());
		tracker.start();
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["included", "final"]);
		await tracker.stop(fixtureControl());
	});

	it("keeps watching after expiry and reports late inclusion and finality", async () => {
		const { clock, rpc, tracker, observations } = setup(2, 50);
		tracker.track({
			ref: fixtureRef({ hashes: [HASH] }),
			revision: 1,
			trackingDeadlineMs: 50,
			expired: false,
		});
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		queueReceipt(rpc, null);
		tracker.start();
		await settle();
		queueBlock(rpc, block(10));
		queueReceipt(rpc, null);
		clock.advance(50);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["expired"]);
		queueBlock(rpc, block(11));
		queueBlock(rpc, { ...block(11), transactions: [HASH] });
		queueReceipt(rpc, receipt(HASH, 11));
		clock.advance(100);
		await settle();
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(12));
		queueBlock(rpc, block(11));
		queueReceipt(rpc, receipt(HASH, 11));
		clock.advance(100);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["expired", "included", "final"]);
		await tracker.stop(fixtureControl());
	});
});
