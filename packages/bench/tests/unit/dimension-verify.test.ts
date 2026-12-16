import { describe, expect, it } from "vitest";
import { summarizeCost } from "../../benchmarks/dimension/cost.js";
import { MINTED_TOPIC } from "../../benchmarks/dimension/counter-contract.js";
import { RpcReadError, VerificationScanError } from "../../benchmarks/dimension/errors.js";
import { scanMintedLogs } from "../../benchmarks/dimension/log-scan.js";
import type { ReadPool } from "../../benchmarks/dimension/read-pool.js";
import type { MintRecord } from "../../benchmarks/dimension/recorder.js";

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const COUNTER = "0x0000000000000000000000000000000000000001";
const MINTER = "0x00000000000000000000000000000000000000aa";

function logFor(id: bigint) {
	return { topics: [MINTED_TOPIC, word(id), word(BigInt(MINTER))] };
}

function poolWith(handler: (filter: { fromBlock: string; toBlock: string }) => unknown): ReadPool {
	return {
		endpointIds: ["e1"],
		raw: async (_method: string, params: readonly unknown[]) =>
			handler(params[0] as { fromBlock: string; toBlock: string }),
	} as unknown as ReadPool;
}

describe("scanMintedLogs", () => {
	it("counts ids in the run range per id and per minter, ignoring foreign ids", async () => {
		const pool = poolWith(() => [logFor(100n), logFor(100n), logFor(101n), logFor(9_999_999n)]);
		const scan = await scanMintedLogs({
			pool,
			counter: COUNTER,
			fromBlock: 1n,
			toBlock: 10n,
			idBase: 100n,
			idSpan: 10n,
		});
		expect(scan.countById.get(100n)).toBe(2);
		expect(scan.countById.get(101n)).toBe(1);
		expect(scan.countById.has(9_999_999n)).toBe(false);
		expect(scan.countByMinter.get(MINTER)).toBe(3);
		expect(scan.totalInRange).toBe(3);
	});

	it("shrinks the block window when a provider rejects the range", async () => {
		const ranges: bigint[] = [];
		const pool = poolWith((filter) => {
			const span = BigInt(filter.toBlock) - BigInt(filter.fromBlock) + 1n;
			ranges.push(span);
			if (span > 1_000n) throw new RpcReadError("eth_getLogs", ["e1"], ["RpcRejectedError"]);
			return [];
		});
		await scanMintedLogs({
			pool,
			counter: COUNTER,
			fromBlock: 0n,
			toBlock: 3_000n,
			idBase: 0n,
			idSpan: 1n,
		});
		expect(ranges[0]).toBe(2_000n);
		expect(Math.min(...ranges.map(Number))).toBeLessThanOrEqual(1_000);
	});

	it("fails with a typed error when even the smallest window is rejected", async () => {
		const pool = poolWith(() => {
			throw new RpcReadError("eth_getLogs", ["e1"], ["RpcRejectedError"]);
		});
		await expect(
			scanMintedLogs({
				pool,
				counter: COUNTER,
				fromBlock: 0n,
				toBlock: 50n,
				idBase: 0n,
				idSpan: 1n,
			}),
		).rejects.toBeInstanceOf(VerificationScanError);
	});
});

describe("summarizeCost", () => {
	const mint = (gasUsed: bigint, price: bigint): MintRecord => ({
		operationId: "op",
		id: 1n,
		wallet: COUNTER,
		nonce: 0,
		hash: "0x01",
		blockNumber: 1,
		gasUsed,
		effectiveGasPriceWei: price,
		reverted: false,
	});

	it("adds execution cost, L1 fee, maintenance and deploy", () => {
		const cost = summarizeCost({
			mints: [mint(50_000n, 10n), mint(50_000n, 10n)],
			maintenance: { count: 1, autoFundCount: 0, gasCostWei: 7n },
			deployWei: 3n,
			l1Fees: { totalWei: 100n, receiptsRead: 2 },
			netBalanceDeltaWei: 1n,
		});
		expect(cost.mintExecutionWei).toBe("1000000");
		expect(cost.mintTotalWei).toBe("1000100");
		expect(cost.perMintWei).toBe("500050");
		expect(cost.totalWei).toBe("1000110");
	});

	it("reports a null L1 fee when the chain exposes none", () => {
		const cost = summarizeCost({
			mints: [mint(1n, 1n)],
			maintenance: { count: 0, autoFundCount: 0, gasCostWei: 0n },
			deployWei: 0n,
			netBalanceDeltaWei: 0n,
		});
		expect(cost.mintL1FeeWei).toBeNull();
	});
});
