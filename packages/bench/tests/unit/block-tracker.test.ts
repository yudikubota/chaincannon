import { describe, expect, it } from "vitest";
import { BlockTracker } from "../../src/block-tracker.js";

describe("BlockTracker", () => {
	describe("record()", () => {
		it("counts an included operation only once when finality arrives", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xold", null, "op-1");
			tracker.record(100, 1700000000, "0xold", 21000n, "op-1");
			expect(tracker.getAll()[0]?.txCount).toBe(1);
			expect(tracker.getAll()[0]?.gasUsed).toBe(21000n);
		});

		it("moves a reorged operation to its canonical block", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xold", 21000n, "op-1");
			tracker.record(101, 1700000002, "0xnew", 22000n, "op-1");
			expect(tracker.getAll()).toMatchObject([
				{ blockNumber: 101, txCount: 1, txHashes: ["0xnew"], gasUsed: 22000n },
			]);
		});
		it("bounds retained hashes and block records", () => {
			const tracker = new BlockTracker(2);
			tracker.record(100, 1000, "0xa", 1n, "op-a");
			tracker.record(101, 1002, "0xb", 2n, "op-b");
			tracker.record(102, 1004, "0xc", 3n, "op-c");
			expect(tracker.getAll().map((block) => block.txHashes)).toEqual([["0xb"], ["0xc"]]);
		});
		it("records a transaction into a new block", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xabc", 21000n);

			const blocks = tracker.getAll();
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toEqual({
				blockNumber: 100,
				timestamp: 1700000000,
				txCount: 1,
				txHashes: ["0xabc"],
				gasUsed: 21000n,
			});
		});

		it("accumulates multiple transactions in the same block", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xabc", 21000n);
			tracker.record(100, 1700000000, "0xdef", 50000n);

			const blocks = tracker.getAll();
			expect(blocks).toHaveLength(1);
			expect(blocks[0]?.txCount).toBe(2);
			expect(blocks[0]?.txHashes).toEqual(["0xabc", "0xdef"]);
			expect(blocks[0]?.gasUsed).toBe(71000n);
		});

		it("tracks transactions across different blocks", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xabc", 21000n);
			tracker.record(101, 1700000002, "0xdef", 21000n);
			tracker.record(102, 1700000004, "0xghi", 21000n);

			expect(tracker.getAll()).toHaveLength(3);
		});
	});

	describe("getAll()", () => {
		it("returns empty array when nothing recorded", () => {
			const tracker = new BlockTracker();
			expect(tracker.getAll()).toEqual([]);
		});

		it("returns blocks sorted by block number", () => {
			const tracker = new BlockTracker();
			// Insert out of order
			tracker.record(103, 1700000006, "0xc", 21000n);
			tracker.record(100, 1700000000, "0xa", 21000n);
			tracker.record(101, 1700000002, "0xb", 21000n);

			const blocks = tracker.getAll();
			expect(blocks.map((b) => b.blockNumber)).toEqual([100, 101, 103]);
		});
	});

	describe("formatHistogram()", () => {
		it("returns no-data message when empty", () => {
			const tracker = new BlockTracker();
			expect(tracker.formatHistogram()).toBe("No blocks recorded.");
		});

		it("formats a single block", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xabc", 21000n);

			const output = tracker.formatHistogram();
			expect(output).toContain("#100");
			expect(output).toContain("1 tx");
			expect(output).toContain("Blocks: 1");
		});

		it("formats multiple blocks with bar chart", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xa", 21000n);
			tracker.record(100, 1700000000, "0xb", 21000n);
			tracker.record(101, 1700000002, "0xc", 21000n);

			const output = tracker.formatHistogram();
			expect(output).toContain("#100");
			expect(output).toContain("#101");
			expect(output).toContain("Total txs: 3");
			expect(output).toContain("Avg tx/block: 1.5");
		});

		it("includes block time analysis when 2+ blocks present", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1000, "0xa", 21000n);
			tracker.record(101, 1002, "0xb", 21000n);

			const output = tracker.formatHistogram();
			expect(output).toContain("Avg block time: 2.0s");
		});

		it("handles zero-tx blocks (all gas used = 0)", () => {
			const tracker = new BlockTracker();
			tracker.record(100, 1700000000, "0xa", 0n);

			const output = tracker.formatHistogram();
			expect(output).toContain("1 tx");
			expect(output).toContain("0 gas");
		});
	});
});
