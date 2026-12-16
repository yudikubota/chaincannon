import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { MAX_CATCHUP_BLOCKS } from "../../src/defaults/confirmation-blocks.js";
import { DefaultConfirmationTracker } from "../../src/defaults/confirmation-tracker.js";
import type {
	ConfirmationObservation,
	ConfirmationTrackerDiagnostic,
} from "../../src/interfaces/confirmation-tracker.js";
import type { Receipt } from "../../src/lifecycle-types.js";
import type { RpcBlock, RpcReadResult } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeScriptExhaustedError } from "../support/fake-errors.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const HASHES = ["0xa1", "0xa2", "0xa3", "0xa4"] as const satisfies readonly Hash[];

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

function queueBlock(rpc: FakeRpcExecutor, value: RpcBlock): void {
	rpc.enqueueRead("eth_getBlockByNumber", {
		value,
		endpointId: "rpc-1",
		endpointLabel: "rpc-1",
		observedAtMs: 0,
	});
}

function receiptResult(value: Receipt | null): RpcReadResult<"eth_getTransactionReceipt"> {
	return { value, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 };
}

function setup(
	maxReadConcurrency = 2,
	onObservation?: (observation: ConfirmationObservation) => Promise<void>,
	onDiagnostic?: (diagnostic: ConfirmationTrackerDiagnostic) => void | Promise<void>,
) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const observations: ConfirmationObservation[] = [];
	const tracker = new DefaultConfirmationTracker({
		clock,
		rpc,
		confirmations: 2,
		pollIntervalMs: 100,
		maxReadConcurrency,
		readTimeoutMs: 50,
		onDiagnostic,
		onObservation:
			onObservation ??
			(async (observation) => {
				observations.push(observation);
			}),
	});
	return { clock, rpc, tracker, observations };
}

function track(tracker: DefaultConfirmationTracker, index: number, deadlineMs = 1_000): void {
	tracker.track({
		ref: fixtureRef({ operationId: `op-${index}`, hashes: [HASHES[index] ?? HASHES[0]] }),
		revision: 0,
		trackingDeadlineMs: deadlineMs,
		expired: false,
	});
}

async function settle(): Promise<void> {
	for (let index = 0; index < 2_000; index++) await Promise.resolve();
}

describe("DefaultConfirmationTracker sweep lifecycle", () => {
	it("does not overlap a stalled head read with later sweeps", async () => {
		const { clock, rpc, tracker } = setup(1);
		let finish!: (result: RpcReadResult<"eth_getBlockByNumber">) => void;
		rpc.enqueueReadStep(
			"eth_getBlockByNumber",
			async () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		track(tracker, 0);
		tracker.start();
		await settle();
		clock.advance(50);
		await settle();
		clock.advance(100);
		await settle();
		expect(rpc.reads).toHaveLength(1);
		finish({ value: block(10), endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 });
		await settle();
		await tracker.stop(fixtureControl());
	});

	it("bounds concurrent initial lookups", async () => {
		const { clock, rpc, tracker } = setup(2);
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		const releases: Array<() => void> = [];
		let active = 0;
		let peak = 0;
		for (let index = 0; index < 4; index++) {
			rpc.enqueueReadStep("eth_getTransactionReceipt", async () => {
				active++;
				peak = Math.max(peak, active);
				await new Promise<void>((resolve) => releases.push(resolve));
				active--;
				return receiptResult(null);
			});
			track(tracker, index);
		}
		tracker.start();
		await settle();
		queueBlock(rpc, block(10));
		clock.advance(2_000);
		await settle();
		expect(active).toBe(2);
		for (const release of releases.splice(0)) release();
		await settle();
		expect(active).toBe(2);
		for (const release of releases.splice(0)) release();
		await settle();
		expect(peak).toBe(2);
		await tracker.stop(fixtureControl());
	});

	it("aborts an active read on stop", async () => {
		const { rpc, tracker, observations } = setup();
		let aborted = false;
		rpc.enqueueReadStep(
			"eth_getBlockByNumber",
			async (input) =>
				new Promise((resolve) => {
					input.control.signal.addEventListener("abort", () => {
						aborted = true;
						resolve({ value: null, endpointId: "rpc-1", endpointLabel: "rpc-1", observedAtMs: 0 });
					});
				}),
		);
		track(tracker, 0);
		tracker.start();
		await settle();
		await tracker.stop(fixtureControl());
		expect(aborted).toBe(true);
		expect(observations).toEqual([]);
	});

	it("honors the stop deadline while an observation callback hangs", async () => {
		const { clock, rpc, tracker } = setup(2, async () => new Promise<void>(() => {}));
		queueBlock(rpc, block(10, [HASHES[0]]));
		queueBlock(rpc, block(10, [HASHES[0]]));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(HASHES[0], 10)));
		track(tracker, 0);
		tracker.start();
		await settle();
		const stopping = tracker.stop({ signal: new AbortController().signal, deadlineMs: 50 });
		let done = false;
		void stopping.then(() => {
			done = true;
		});
		await settle();
		expect(done).toBe(false);
		clock.advance(50);
		await stopping;
		expect(done).toBe(true);
	});

	it("reports an observer error and retries its observation", async () => {
		const received: ConfirmationObservation[] = [];
		let attempts = 0;
		const logged: string[] = [];
		const { clock, rpc, tracker } = setup(
			2,
			async (observation) => {
				attempts++;
				if (attempts === 1) throw new FakeScriptExhaustedError("observer");
				received.push(observation);
			},
			(entry) => {
				logged.push(entry.operationId);
			},
		);
		queueBlock(rpc, block(10, [HASHES[0]]));
		queueBlock(rpc, block(10, [HASHES[0]]));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(HASHES[0], 10)));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(HASHES[0], 10)));
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		track(tracker, 0, 5_000);
		tracker.start();
		await settle();
		clock.advance(2_000);
		await settle();
		expect(attempts).toBe(2);
		expect(received.map((item) => item.kind)).toEqual(["included"]);
		expect(logged).toEqual(["op-0"]);
		await tracker.stop(fixtureControl());
	});

	it("removes all per-hash state on untrack", async () => {
		const { clock, rpc, tracker } = setup();
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		let finish!: (result: RpcReadResult<"eth_getTransactionReceipt">) => void;
		rpc.enqueueReadStep(
			"eth_getTransactionReceipt",
			async () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		track(tracker, 0);
		tracker.start();
		await settle();
		queueBlock(rpc, block(10));
		clock.advance(2_000);
		await settle();
		expect(tracker.stats()).toEqual({ families: 1, hashes: 1, pendingHashes: 1 });
		tracker.untrack({ operationId: "op-0" });
		expect(tracker.stats()).toEqual({ families: 0, hashes: 0, pendingHashes: 0 });
		finish(receiptResult(null));
		await settle();
		await tracker.stop(fixtureControl());
	});

	it("falls back to per-hash lookup after a failed head read", async () => {
		const { clock, rpc, tracker, observations } = setup();
		rpc.enqueueReadError("eth_getBlockByNumber", new FakeScriptExhaustedError("head"));
		rpc.enqueueReadError("eth_getBlockByNumber", new FakeScriptExhaustedError("head"));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(HASHES[0], 9)));
		queueBlock(rpc, block(9));
		track(tracker, 0, 5_000);
		tracker.start();
		await settle();
		clock.advance(2_000);
		await settle();
		expect(observations.map((item) => item.kind)).toEqual(["included"]);
		await tracker.stop(fixtureControl());
	});

	it("does not include a mismatched or failed receipt read", async () => {
		const { clock, rpc, tracker, observations } = setup();
		queueBlock(rpc, block(10, [HASHES[0]]));
		queueBlock(rpc, block(10, [HASHES[0]]));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(receipt(HASHES[1], 10)));
		track(tracker, 0);
		tracker.start();
		await settle();
		queueBlock(rpc, block(11, [HASHES[0]]));
		queueBlock(rpc, block(11, [HASHES[0]]));
		rpc.enqueueReadError("eth_getTransactionReceipt", new FakeScriptExhaustedError("receipt"));
		clock.advance(100);
		await settle();
		expect(observations).toEqual([]);
		await tracker.stop(fixtureControl());
	});

	it("caps catch-up to 64 heights after a large head gap", async () => {
		const { clock, rpc, tracker } = setup();
		queueBlock(rpc, block(10));
		queueBlock(rpc, block(10));
		rpc.enqueueRead("eth_getTransactionReceipt", receiptResult(null));
		track(tracker, 0);
		tracker.start();
		await settle();
		queueBlock(rpc, block(100));
		for (let height = 100 - MAX_CATCHUP_BLOCKS + 1; height <= 100; height++)
			queueBlock(rpc, block(height));
		clock.advance(100);
		await settle();
		const numbered = rpc.reads.filter(
			(read) => read.method === "eth_getBlockByNumber" && typeof read.params[0] === "number",
		);
		expect(numbered).toHaveLength(MAX_CATCHUP_BLOCKS + 1);
		await tracker.stop(fixtureControl());
	});
});
