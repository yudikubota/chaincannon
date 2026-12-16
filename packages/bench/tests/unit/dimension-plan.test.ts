import { describe, expect, it } from "vitest";
import { parseDimensionArgs } from "../../benchmarks/dimension/args.js";
import { DimensionConfigError, safeErrorSummary } from "../../benchmarks/dimension/errors.js";
import { buildPhases, buildPlan, defaultVolume } from "../../benchmarks/dimension/plan.js";
import { SpendGuard } from "../../benchmarks/dimension/spend-guard.js";
import { chainMeta } from "../../benchmarks/lib/types.js";

const meta = (name: string) => {
	const found = chainMeta(name);
	if (!found) throw new Error("missing chain");
	return found;
};

describe("dimension chain metadata", () => {
	it("marks the three cheap mainnets and keeps testnets unmarked", () => {
		expect(["base", "arbitrum-one", "polygon"].map((n) => meta(n).mainnet)).toEqual([
			true,
			true,
			true,
		]);
		expect(meta("base-sepolia").mainnet).toBeUndefined();
		expect(meta("ethereum-sepolia").chainId).toBe(11155111);
		expect(meta("base").chainId).toBe(8453);
		expect(meta("arbitrum-one").chainId).toBe(42161);
		expect(meta("polygon").chainId).toBe(137);
	});
});

describe("dimension plan", () => {
	it("uses the documented default volumes", () => {
		expect(defaultVolume(meta("base-sepolia"))).toEqual({ mints: 10_000, tps: 50 });
		expect(defaultVolume(meta("ethereum-sepolia"))).toEqual({ mints: 2_000, tps: 10 });
		expect(defaultVolume(meta("base"))).toEqual({ mints: 5_000, tps: 25 });
	});

	it("splits a run into ramp, hold and cool-down that cover the requested volume", () => {
		const phases = buildPhases(10_000, 50);
		expect(phases.map((p) => p.name)).toEqual(["ramp", "hold", "cool-down"]);
		const capacity = phases.reduce(
			(sum, p) => sum + ((p.rate + (p.rampTo ?? p.rate)) / 2) * p.duration,
			0,
		);
		expect(capacity).toBeGreaterThanOrEqual(10_000);
	});

	it("schedules chaos at 40% and 70% and keeps the windows from overlapping", () => {
		const args = parseDimensionArgs(["--chain", "base-sepolia"]);
		const plan = buildPlan(meta("base-sepolia"), args);
		const [first, second] = plan.chaos;
		expect(first?.mode).toBe("503");
		expect(second?.mode).toBe("blackhole");
		expect(first?.atSeconds).toBe(Math.round(plan.expectedSeconds * 0.4));
		expect(second?.atSeconds).toBe(Math.round(plan.expectedSeconds * 0.7));
		expect((first?.atSeconds ?? 0) + (first?.durationSeconds ?? 0)).toBeLessThan(
			second?.atSeconds ?? 0,
		);
	});

	it("clamps the chaos window on short runs", () => {
		const args = parseDimensionArgs(["--chain", "anvil-local", "--mints", "100", "--tps", "10"]);
		const plan = buildPlan(meta("anvil-local"), args);
		expect(plan.chaos[0]?.durationSeconds).toBeLessThan(60);
	});
});

describe("parseDimensionArgs", () => {
	it("parses mainnet guards and sweep mode", () => {
		const args = parseDimensionArgs([
			"--chain",
			"base",
			"--mainnet",
			"--max-spend",
			"0.01",
			"--sweep",
		]);
		expect(args.mainnet).toBe(true);
		expect(args.maxSpendWei).toBe(10_000_000_000_000_000n);
		expect(args.sweepOnly).toBe(true);
		expect(args.wallets).toBe(10);
	});

	it("defaults the success threshold to 99% and accepts --min-success", () => {
		expect(parseDimensionArgs(["--chain", "base"]).minSuccessBps).toBe(9_900n);
		expect(parseDimensionArgs(["--chain", "base", "--min-success", "95"]).minSuccessBps).toBe(
			9_500n,
		);
		expect(parseDimensionArgs(["--chain", "base", "--min-success", "97.5"]).minSuccessBps).toBe(
			9_750n,
		);
		for (const bad of ["0", "101", "abc", "-5"])
			expect(() => parseDimensionArgs(["--chain", "base", "--min-success", bad])).toThrow(
				DimensionConfigError,
			);
	});

	it("rejects unknown flags, bad counters and missing chain", () => {
		expect(() => parseDimensionArgs(["--chain", "base", "--wat"])).toThrow(DimensionConfigError);
		expect(() => parseDimensionArgs(["--chain", "base", "--counter", "0x12"])).toThrow(
			DimensionConfigError,
		);
		expect(() => parseDimensionArgs([])).toThrow(DimensionConfigError);
	});
});

describe("SpendGuard", () => {
	it("trips once when measured spend reaches the cap", () => {
		let trips = 0;
		const guard = new SpendGuard(100n, 5n, () => trips++, 10n);
		guard.recordGasCost(40n, true);
		expect(guard.snapshot().tripped).toBe(false);
		guard.recordGasCost(40n, true);
		guard.recordGasCost(40n, true);
		expect(trips).toBe(1);
		expect(guard.snapshot().measuredWei).toBe(10n + 3n * 45n);
	});

	it("never trips without a cap", () => {
		const guard = new SpendGuard(undefined, 0n, () => {
			throw new Error("unexpected trip");
		});
		guard.recordGasCost(10n ** 30n, true);
		expect(guard.snapshot().tripped).toBe(false);
	});
});

describe("safeErrorSummary", () => {
	it("hides the message of foreign errors that may embed endpoint URLs", () => {
		const foreign = new Error("request to https://secret.example/key failed");
		expect(safeErrorSummary(foreign)).toBe("Error");
		expect(safeErrorSummary(new DimensionConfigError("--chain"))).toContain("--chain");
	});
});
