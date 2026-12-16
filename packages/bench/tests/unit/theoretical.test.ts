import { describe, expect, it } from "vitest";
import { analyzeTheoreticalMax, formatTheoreticalReport } from "../../src/theoretical.js";
import type { ChainInfo, Percentiles } from "../../src/types.js";

function makeChainInfo(overrides: Partial<ChainInfo> = {}): ChainInfo {
	return {
		chainId: 1,
		blockGasLimit: 30_000_000n,
		blockTime: 2,
		gasPrice: 1_000_000_000n,
		...overrides,
	};
}

function makePercentiles(overrides: Partial<Percentiles> = {}): Percentiles {
	return {
		min: 0,
		p50: 0,
		p95: 0,
		p99: 0,
		max: 0,
		avg: 0,
		count: 0,
		...overrides,
	};
}

describe("analyzeTheoreticalMax", () => {
	it("computes theoretical TPS for simple transfer gas", () => {
		const chain = makeChainInfo({ blockGasLimit: 30_000_000n, blockTime: 2 });
		const gasUsed = makePercentiles({ avg: 21000, count: 10 });

		const tps = 100;
		const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);

		// maxTxPerBlock = 30_000_000 / 21_000 = 1428
		expect(analysis.maxTxPerBlock).toBe(1428);
		// effectiveTxPerBlock = 1428 * 0.6 = 856
		expect(analysis.effectiveTxPerBlock).toBe(856);
		// theoreticalTps = 856 * 0.5 = 428
		expect(analysis.theoreticalTps).toBe(428);
		expect(analysis.theoreticalPerHour).toBe(Math.floor(428 * 3600));
		expect(analysis.theoreticalPerDay).toBe(Math.floor(428 * 3600) * 24);
	});

	it("uses default gas (21000) when avg is 0", () => {
		const chain = makeChainInfo();
		const gasUsed = makePercentiles({ avg: 0, count: 0 });

		const analysis = analyzeTheoreticalMax(chain, gasUsed, 0, 0, 0);

		expect(analysis.avgGasPerTx).toBe(21000);
	});

	it("uses default block time (2s) when blockTime is 0", () => {
		const chain = makeChainInfo({ blockTime: 0 });
		const gasUsed = makePercentiles({ avg: 21000, count: 1 });

		const analysis = analyzeTheoreticalMax(chain, gasUsed, 0, 0, 0);

		expect(analysis.blockTime).toBe(2);
	});

	it("accepts custom utilization target", () => {
		const chain = makeChainInfo({ blockGasLimit: 30_000_000n, blockTime: 2 });
		const gasUsed = makePercentiles({ avg: 21000, count: 10 });

		const tps = 100;
		const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24, 1.0);

		// At 100% utilization, effectiveTxPerBlock == maxTxPerBlock
		expect(analysis.effectiveTxPerBlock).toBe(analysis.maxTxPerBlock);
		expect(analysis.utilizationTarget).toBe(1.0);
	});

	it("computes efficiency ratio", () => {
		const chain = makeChainInfo();
		const gasUsed = makePercentiles({ avg: 21000, count: 10 });

		const tps = 100;
		const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);

		expect(analysis.endToEndTps).toBe(100);
		expect(analysis.efficiency).toBeCloseTo(100 / analysis.theoreticalTps, 5);
	});

	it("returns 0 efficiency when theoretical is 0", () => {
		// Edge case: no gas data and block time = 0 both defaulted
		const chain = makeChainInfo({ blockGasLimit: 0n });
		const gasUsed = makePercentiles({ avg: 21000, count: 1 });

		const tps = 50;
		const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);

		expect(analysis.maxTxPerBlock).toBe(0);
		expect(analysis.theoreticalTps).toBe(0);
		expect(analysis.efficiency).toBe(0);
	});

	describe("estimateTimeForRecords()", () => {
		it("estimates time using end-to-end TPS when available", () => {
			const chain = makeChainInfo();
			const gasUsed = makePercentiles({ avg: 21000, count: 10 });

			const tps = 10;
			const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);
			const est = analysis.estimateTimeForRecords(1000);

			// 1000 records / 10 TPS = 100 seconds
			expect(est.seconds).toBe(100);
			expect(est.minutes).toBeCloseTo(100 / 60);
			expect(est.hours).toBeCloseTo(100 / 3600);
			expect(est.formatted).toContain("minutes");
		});

		it("falls back to theoretical TPS when end-to-end TPS is 0", () => {
			const chain = makeChainInfo();
			const gasUsed = makePercentiles({ avg: 21000, count: 10 });

			const analysis = analyzeTheoreticalMax(chain, gasUsed, 0, 0, 0);
			const est = analysis.estimateTimeForRecords(1000);

			expect(est.seconds).toBeGreaterThan(0);
			expect(est.seconds).toBeLessThan(Infinity);
		});

		it("returns Infinity when both rates are 0", () => {
			const chain = makeChainInfo({ blockGasLimit: 0n });
			const gasUsed = makePercentiles({ avg: 21000, count: 1 });

			const analysis = analyzeTheoreticalMax(chain, gasUsed, 0, 0, 0);
			const est = analysis.estimateTimeForRecords(1000);

			expect(est.seconds).toBe(Infinity);
		});

		it("formats large durations in days", () => {
			const chain = makeChainInfo();
			const gasUsed = makePercentiles({ avg: 21000, count: 10 });

			const tps = 1;
			const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);
			// 7_000_000 / 1 TPS = 7_000_000 seconds = ~81 days
			const est = analysis.estimateTimeForRecords(7_000_000);

			expect(est.formatted).toContain("days");
		});

		it("formats short durations in seconds", () => {
			const chain = makeChainInfo();
			const gasUsed = makePercentiles({ avg: 21000, count: 10 });

			const tps = 100;
			const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);
			const est = analysis.estimateTimeForRecords(50);

			// 50 / 100 = 0.5 seconds
			expect(est.formatted).toContain("seconds");
		});
	});
});

describe("formatTheoreticalReport", () => {
	it("produces a formatted string with all fields", () => {
		const chain = makeChainInfo();
		const gasUsed = makePercentiles({ avg: 21000, count: 10 });
		const tps = 100;
		const analysis = analyzeTheoreticalMax(chain, gasUsed, tps, tps * 3600, tps * 3600 * 24);

		const report = formatTheoreticalReport(analysis);

		expect(report).toContain("Theoretical Analysis");
		expect(report).toContain("Block Gas Limit");
		expect(report).toContain("Block Time");
		expect(report).toContain("Avg Gas Per Tx");
		expect(report).toContain("Theoretical TPS");
		expect(report).toContain("End-to-End TPS");
		expect(report).toContain("Efficiency");
	});
});
