import { describe, expect, it, vi } from "vitest";
import { DEFAULT_BENCH_HISTORY_LIMIT, type FireOptions } from "../../src/types.js";
import { FakeBench, REQUEST } from "./chaincannon-bench-fixture.js";

const fireOptions: FireOptions = { transaction: () => REQUEST, amount: 3, rate: 1_000 };

describe("ChainCannonBench runs", () => {
	it("accounts for every operation, submission, receipt, and signed attempt", async () => {
		const bench = new FakeBench();
		expect(bench.report()).toBeNull();
		expect(bench.printReport()).toContain("No results available");
		const result = await bench.fire(fireOptions);
		expect(bench.initializations).toBe(1);
		expect(result.summary).toMatchObject({
			totalOperations: 3,
			totalSubmitted: 3,
			totalConfirmed: 3,
			totalReverted: 0,
			totalFailed: 0,
			totalDropped: 0,
			totalUnresolved: 0,
			totalSignedAttempts: 3,
			walletsUsed: 1,
		});
		expect(result.phases).toHaveLength(1);
		expect(result.phases[0]?.submitted).toBe(3);
		expect(bench.report()?.transactions).toHaveLength(3);
		expect(bench.getTransactionLog()).toHaveLength(3);
		expect(bench.printReport()).toContain("ChainCannon Report");
	});

	it("passes factory context and keeps consecutive runs separate", async () => {
		const factory = vi.fn(() => REQUEST);
		const bench = new FakeBench();
		const first = await bench.fire({ transaction: factory, amount: 2, rate: 1_000 });
		const firstId = bench.getTransactionLog()[0]?.operationId;
		const second = await bench.fire({ transaction: factory, amount: 1, rate: 1_000 });
		expect(first.summary.totalOperations).toBe(2);
		expect(second.summary.totalOperations).toBe(1);
		expect(bench.report()?.historyTotal).toBe(1);
		expect(bench.getTransactionLog()[0]?.operationId).not.toBe(firstId);
		expect(factory).toHaveBeenCalledTimes(3);
		expect(factory.mock.calls[0]?.[0]).toMatchObject({
			iterationIndex: 0,
			wallet: { chainId: 1 },
		});
		expect(factory.mock.calls[0]?.[0].control.signal).toBeInstanceOf(AbortSignal);
	});

	it("stop halts production and drains submitted work", async () => {
		const bench = new FakeBench({ settlement: "manual" });
		const running = bench.fire({ transaction: () => REQUEST, duration: 10, rate: 100 });
		await bench.waitForOperations(1);
		let settled = false;
		const stopping = bench.stop().then((result) => {
			settled = true;
			return result;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);
		bench.confirmAll();
		const [stopped, fired] = await Promise.all([stopping, running]);
		expect(stopped).toBe(fired);
		expect(fired.duration).toBeLessThan(10);
		expect(fired.summary.totalUnresolved).toBe(0);
	});

	it("phase deadline prevents late dispatch after a capacity wait", async () => {
		const bench = new FakeBench({ submissionDelayMs: 30, maxInFlight: 1 });
		const result = await bench.fire({ transaction: () => REQUEST, duration: 0.02, rate: 1_000 });
		expect(result.summary.totalOperations).toBeLessThanOrEqual(1);
	});

	it("creates each phase's full quota despite the floored schedule", async () => {
		const bench = new FakeBench();
		const result = await bench.fire({
			transaction: () => REQUEST,
			phases: [
				{ name: "ramp", duration: 0.05, rate: 20, rampTo: 100 },
				{ name: "hold", duration: 0.07, rate: 100 },
			],
		});
		expect(result.summary.totalOperations).toBe(3 + 7);
	});

	it("uses a per-block interval rather than total confirmation delay", async () => {
		const bench = new FakeBench({ confirmationBlocks: 3 });
		const result = await bench.fire({ transaction: () => REQUEST, amount: 1, rate: 1_000 });
		expect(result.chain.blockTime).toBe(12);
	});

	it("close aborts in-flight submissions and runs bench plugin cleanup", async () => {
		const bench = new FakeBench({ settlement: "blocked" });
		const cleanup = vi.fn();
		bench.use({ kind: "bench", setup: () => cleanup });
		const running = bench.fire({ transaction: () => REQUEST, duration: 10, rate: 100 });
		await bench.waitForOperations(1);
		const closed = await bench.close();
		const result = await running;
		expect(closed.complete).toBe(true);
		expect(bench.submissionSignals.every((signal) => signal.aborted)).toBe(true);
		expect(result.duration).toBeLessThan(10);
		expect(cleanup).toHaveBeenCalledOnce();
	});

	it("counts replacement once and retains both signed hashes", async () => {
		const bench = new FakeBench({ settlement: "manual" });
		const running = bench.fire({ transaction: () => REQUEST, amount: 1, rate: 1_000 });
		await bench.waitForOperations(1);
		bench.replace(bench.firstEntry().operationId);
		bench.confirmAll();
		const result = await running;
		expect(result.summary).toMatchObject({
			totalOperations: 1,
			totalSubmitted: 1,
			totalConfirmed: 1,
			totalSignedAttempts: 2,
		});
		expect(bench.report()?.transactions[0]?.hashes).toHaveLength(2);
	});

	it("reconciles a late confirmation without double counting", async () => {
		const bench = new FakeBench({ settlement: "dropped" });
		const result = await bench.fire({ transaction: () => REQUEST, amount: 1, rate: 1_000 });
		expect(result.summary).toMatchObject({ totalOperations: 1, totalDropped: 1 });
		bench.confirm(bench.firstEntry().operationId, true);
		expect(result.summary).toMatchObject({
			totalOperations: 1,
			totalSubmitted: 1,
			totalConfirmed: 1,
			totalDropped: 0,
			totalUnresolved: 0,
		});
		expect(bench.report()?.transactions[0]?.outcome).toBe("confirmed");
	});

	it("bounds report history and exposes truncation", async () => {
		const bench = new FakeBench({ historyLimit: 2 });
		const result = await bench.fire({ transaction: () => REQUEST, amount: 5, rate: 1_000 });
		expect(result.summary.totalOperations).toBe(5);
		expect(bench.report()).toMatchObject({
			historyLimit: 2,
			historyTotal: 5,
			historyTruncated: 3,
		});
		expect(bench.getTransactionLog()).toHaveLength(2);
		expect(bench.getBlockStats().flatMap((block) => block.txHashes)).toHaveLength(2);
		expect(DEFAULT_BENCH_HISTORY_LIMIT).toBeGreaterThan(2);
	});

	it("does not retain finalized references during a long run", async () => {
		const bench = new FakeBench({ historyLimit: 2 });
		const running = bench.fire({ transaction: () => REQUEST, duration: 0.1, rate: 1_000 });
		await bench.waitForOperations(20);
		const internal = bench as unknown as { activeRun?: { refs: Map<string, unknown> } };
		expect(internal.activeRun?.refs.size).toBe(0);
		await running;
	});

	it("removes RPC credentials and paths from report labels", async () => {
		const streamed: unknown[] = [];
		const bench = new FakeBench({
			historySink: (entry) => {
				streamed.push(entry);
			},
		});
		await bench.fire({ transaction: () => REQUEST, amount: 1, rate: 1_000 });
		const report = JSON.stringify(bench.report(), (_key, value: unknown) =>
			typeof value === "bigint" ? value.toString() : value,
		);
		expect(report).toContain("rpc.example");
		expect(report).not.toContain("secret-token");
		expect(report).not.toContain("user:pass");
		expect(report).not.toContain("/private");
		const log = JSON.stringify(bench.getTransactionLog(), (_key, value: unknown) =>
			typeof value === "bigint" ? value.toString() : value,
		);
		expect(log).not.toContain("https://");
		expect(log).not.toContain("secret-token");
		const stream = JSON.stringify(streamed, (_key, value: unknown) =>
			typeof value === "bigint" ? value.toString() : value,
		);
		expect(stream).not.toContain("https://");
		expect(stream).not.toContain("secret-token");
	});

	it("provides report and analysis accessors", async () => {
		const bench = new FakeBench();
		expect(bench.analyze()).toBeNull();
		expect(bench.analyzeFormatted()).toContain("No chain info");
		expect(await bench.saveReport()).toBeNull();
		await bench.fire({ transaction: () => REQUEST, amount: 1, rate: 1_000 });
		expect(bench.analyze()).toHaveProperty("theoreticalTps");
		expect(bench.analyzeFormatted()).toContain("Theoretical");
		expect(bench.getBlockStats()).toHaveLength(1);
		expect(typeof bench.formatBlockHistogram()).toBe("string");
		expect(await bench.saveReport()).toBeNull();
	});
});
