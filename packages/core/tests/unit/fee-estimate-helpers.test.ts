import { describe, expect, it, vi } from "vitest";
import { bumpFee, ceilDiv, replacementFees } from "../../src/defaults/fee-math.js";
import { GasEstimateCache } from "../../src/defaults/gas-estimate-cache.js";
import { highestExposedFees } from "../../src/defaults/transaction-preparer-validation.js";
import { ReplacementLimitError } from "../../src/error-state.js";
import type { ReplacementOptions } from "../../src/interfaces/transaction-preparer.js";

const replacement: ReplacementOptions = {
	afterMs: 30_000,
	maxReplacements: 3,
	bumpBps: 11_250n,
	repairIntervalMs: 5_000,
};

describe("fee and estimate helpers", () => {
	it("uses ceiling arithmetic and only applies absolute replacement caps", () => {
		expect(ceilDiv(21_001n * 12_000n, 10_000n)).toBe(25_202n);
		expect(Array.from({ length: 8 }, (_, tip) => bumpFee(BigInt(tip), 11_250n))).toEqual([
			1n,
			2n,
			3n,
			4n,
			5n,
			6n,
			7n,
			8n,
		]);
		expect(
			replacementFees({
				operationId: "a",
				initial: { type: "legacy", gasPrice: 10n },
				previous: { type: "legacy", gasPrice: 10n },
				options: replacement,
			}),
		).toEqual({ type: "legacy", gasPrice: 12n });
		expect(
			replacementFees({
				operationId: "a",
				initial: { type: "legacy", gasPrice: 10n },
				previous: { type: "legacy", gasPrice: 19n },
				options: replacement,
			}),
		).toEqual({ type: "legacy", gasPrice: 22n });
		expect(
			replacementFees({
				operationId: "a",
				initial: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
				previous: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
				freshBaseFeePerGas: 100n,
				options: replacement,
			}),
		).toEqual({ type: "eip1559", maxFeePerGas: 202n, maxPriorityFeePerGas: 2n });
		expect(() =>
			replacementFees({
				operationId: "a",
				initial: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
				previous: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
				freshBaseFeePerGas: 100n,
				options: { ...replacement, maxFeePerGasWei: 201n },
			}),
		).toThrow(ReplacementLimitError);
		expect(() =>
			replacementFees({
				operationId: "a",
				initial: { type: "legacy", gasPrice: 10n },
				previous: { type: "legacy", gasPrice: 10n },
				options: { ...replacement, maxFeePerGasWei: 11n },
			}),
		).toThrow(ReplacementLimitError);
	});

	it("bounds estimate cache, expires entries, and coalesces in-flight work", async () => {
		const cache = new GasEstimateCache({ enabled: true, ttlMs: 2_000, maxEntries: 2 });
		const intent = {
			chainId: 8453,
			address: `0x${"11".repeat(20)}` as const,
			to: `0x${"22".repeat(20)}` as const,
			value: 0n,
			data: "0x" as const,
			fees: { type: "legacy" as const, gasPrice: 1n },
		};
		let resolve: (gas: bigint) => void = () => undefined;
		const pending = new Promise<bigint>((done) => {
			resolve = done;
		});
		const load = vi.fn(() => pending);
		const input = { intent, blockHash: `0x${"aa".repeat(32)}`, nowMs: 0, load };
		const first = cache.estimate(input);
		const second = cache.estimate(input);
		resolve(21_000n);
		expect(await Promise.all([first, second])).toEqual([21_000n, 21_000n]);
		expect(load).toHaveBeenCalledTimes(1);
		await cache.estimate({ ...input, intent: { ...intent, value: 1n }, load: async () => 22_000n });
		await cache.estimate({ ...input, intent: { ...intent, value: 2n }, load: async () => 23_000n });
		expect(cache.size()).toBe(2);
		await cache.estimate({ ...input, nowMs: 2_001, load: async () => 24_000n });
		expect(cache.size()).toBe(2);
		await cache.estimate({
			...input,
			blockHash: `0x${"bb".repeat(32)}`,
			load: async () => 25_000n,
		});
		expect(cache.size()).toBe(1);
	});

	it("uses the independent maximum of each exposed EIP-1559 fee field", () => {
		const tx = {
			chainId: 8453,
			address: `0x${"11".repeat(20)}` as const,
			to: `0x${"22".repeat(20)}` as const,
			value: 0n,
			data: "0x" as const,
			gas: 21_000n,
			nonce: 0,
		};
		const family = [
			{
				hash: `0x${"aa".repeat(32)}` as const,
				serialized: "0x" as const,
				transaction: {
					...tx,
					fees: { type: "eip1559" as const, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n },
				},
				createdAtMs: 0,
				attemptIndex: 0,
			},
			{
				hash: `0x${"bb".repeat(32)}` as const,
				serialized: "0x" as const,
				transaction: {
					...tx,
					fees: { type: "eip1559" as const, maxFeePerGas: 90n, maxPriorityFeePerGas: 20n },
				},
				createdAtMs: 1,
				attemptIndex: 1,
			},
		];
		const exposures = family.map((attempt) => ({
			hash: attempt.hash,
			invocationCount: 1,
			rejectionCount: 0,
			uncertain: false,
			accepted: true,
		}));
		expect(highestExposedFees(family, exposures)).toEqual({
			type: "eip1559",
			maxFeePerGas: 100n,
			maxPriorityFeePerGas: 20n,
		});
	});

	it("bounds tracked in-flight estimates under distinct-key pressure", async () => {
		const cache = new GasEstimateCache({ enabled: true, ttlMs: 2_000, maxEntries: 1 });
		const intent = {
			chainId: 8453,
			address: `0x${"11".repeat(20)}` as const,
			to: `0x${"22".repeat(20)}` as const,
			value: 0n,
			data: "0x" as const,
			fees: { type: "legacy" as const, gasPrice: 1n },
		};
		let finishFirst: (gas: bigint) => void = () => undefined;
		let finishSecond: (gas: bigint) => void = () => undefined;
		const firstLoad = vi.fn(
			() =>
				new Promise<bigint>((done) => {
					finishFirst = done;
				}),
		);
		const secondLoad = vi.fn(
			() =>
				new Promise<bigint>((done) => {
					finishSecond = done;
				}),
		);
		const first = cache.estimate({ intent, blockHash: "head", nowMs: 0, load: firstLoad });
		const secondInput = {
			intent: { ...intent, value: 1n },
			blockHash: "head",
			nowMs: 0,
			load: secondLoad,
		};
		const second = cache.estimate(secondInput);
		expect(cache.inFlightSize()).toBe(1);
		expect(secondLoad).toHaveBeenCalledTimes(1);
		const third = cache.estimate({ ...secondInput, load: async () => 23_000n });
		expect(await third).toBe(23_000n);
		finishFirst(21_000n);
		finishSecond(22_000n);
		expect(await Promise.all([first, second])).toEqual([21_000n, 22_000n]);
		expect(cache.inFlightSize()).toBe(0);
	});

	it("does not restore an old-head estimate after a newer head arrives", async () => {
		const cache = new GasEstimateCache({ enabled: true, ttlMs: 2_000, maxEntries: 2 });
		const intent = {
			chainId: 8453,
			address: `0x${"11".repeat(20)}` as const,
			to: `0x${"22".repeat(20)}` as const,
			value: 0n,
			data: "0x" as const,
			fees: { type: "legacy" as const, gasPrice: 1n },
		};
		let finishOld: (gas: bigint) => void = () => undefined;
		const old = cache.estimate({
			intent,
			blockHash: "old",
			nowMs: 0,
			load: () =>
				new Promise<bigint>((done) => {
					finishOld = done;
				}),
		});
		await cache.estimate({ intent, blockHash: "new", nowMs: 1, load: async () => 22_000n });
		finishOld(21_000n);
		expect(await old).toBe(21_000n);
		expect(cache.size()).toBe(1);
	});
});
