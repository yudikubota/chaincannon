import { describe, expect, it } from "vitest";
import type { HealthBook } from "../../src/defaults/rpc-health-book.js";
import {
	decay,
	newCell,
	newCounts,
	p95Estimate,
	recordLatency,
	recordRateLimit,
} from "../../src/defaults/rpc-health-cell.js";
import type { HealthOutcome } from "../../src/defaults/rpc-health-outcome.js";
import { availability, latencyFactor, routingWeight } from "../../src/defaults/rpc-health-score.js";
import { rpcMethodClass } from "../../src/defaults/rpc-method-class.js";
import type { RpcBreakerState } from "../../src/interfaces/rpc-health.js";
import { FakeClock } from "../support/fake-clock.js";
import { createHealthBook } from "../support/health-fixtures.js";

const HARD: HealthOutcome = { kind: "hard", censored: false };
const GOOD: HealthOutcome = { kind: "good" };

function outcome(book: HealthBook, result: HealthOutcome, probe = false): void {
	book.report(book.begin("a", "light", probe), result);
}

describe("decayed counters", () => {
	it("halves exactly at one half-life and quarters at two", () => {
		const counts = newCounts(0);
		counts.good = 8;
		counts.bad = 4;
		expect(decay(counts, 30_000, 30_000)).toMatchObject({ good: 4, bad: 2 });
		expect(decay(counts, 60_000, 30_000)).toMatchObject({ good: 2, bad: 1 });
	});

	it("starts neutral and gives cold endpoints full availability", () => {
		expect(availability(newCounts(0))).toBe(1);
		expect(availability({ good: 0, bad: 1, atMs: 0 })).toBeCloseTo(2 / 3);
	});
});

describe("RFC 6298 latency", () => {
	it("smooths srtt with alpha 1/8 and rttvar with beta 1/4", () => {
		const cell = newCell(0);
		recordLatency(cell, 100, 0);
		expect(cell).toMatchObject({ srttMs: 100, rttvarMs: 50 });
		recordLatency(cell, 200, 0);
		expect(cell.srttMs).toBeCloseTo(112.5);
		expect(cell.rttvarMs).toBeCloseTo(62.5);
		expect(p95Estimate(cell)).toBeCloseTo(237.5);
	});

	it("scores latency relative to the peer median and stays neutral on thin samples", () => {
		const pool = [
			{ p95Ms: 100, samples: 5 },
			{ p95Ms: 400, samples: 5 },
		];
		expect(latencyFactor({ p95Ms: 400, samples: 5 }, pool)).toBeCloseTo(270 / 420);
		expect(latencyFactor({ p95Ms: 100, samples: 5 }, pool)).toBe(1);
		expect(latencyFactor({ p95Ms: 400, samples: 2 }, pool)).toBe(1);
		expect(latencyFactor({ p95Ms: 400, samples: 5 }, [pool[1] as never])).toBe(1);
		expect(latencyFactor({ p95Ms: 100_000, samples: 5 }, pool)).toBe(0.1);
	});

	it("does not read millisecond jitter on a local node as slowness", () => {
		const pool = [
			{ p95Ms: 2, samples: 5 },
			{ p95Ms: 3, samples: 5 },
			{ p95Ms: 8, samples: 5 },
		];
		expect(latencyFactor({ p95Ms: 8, samples: 5 }, pool)).toBeGreaterThan(0.8);
	});

	it("never routes a healthy endpoint to zero weight", () => {
		expect(routingWeight(0, 1)).toBe(0.02);
		expect(routingWeight(0.5, 0.5)).toBeCloseTo(0.125);
	});
});

describe("rate-limit cells", () => {
	const hit = (nowMs: number, startedAtMs = nowMs, retryAfterMs?: number) => ({
		nowMs,
		startedAtMs,
		retryAfterMs,
		capMs: 30_000,
		halfLifeMs: 30_000,
	});

	it("doubles per consecutive hit, ignores bursts from older requests, and resets after quiet", () => {
		const cell = newCell(0);
		expect(recordRateLimit(cell, hit(0))).toBe(true);
		expect(cell.limitedUntilMs).toBe(1_000);
		expect(recordRateLimit(cell, hit(5, 0))).toBe(false);
		expect(cell.limitedUntilMs).toBe(1_005);
		recordRateLimit(cell, hit(1_500));
		expect(cell.limitedUntilMs).toBe(1_500 + 2_000);
		recordRateLimit(cell, hit(20_000));
		expect(cell.limitedUntilMs).toBe(21_000);
	});

	it("floors Retry-After at 250 ms and caps the pause", () => {
		const cell = newCell(0);
		recordRateLimit(cell, hit(0, 0, 0));
		expect(cell.limitedUntilMs).toBe(250);
		recordRateLimit(cell, hit(300, 300, 600_000));
		expect(cell.limitedUntilMs).toBe(300 + 30_000);
	});
});

describe("method classes", () => {
	it.each([
		["eth_sendRawTransaction", "send"],
		["eth_getTransactionReceipt", "tx"],
		["eth_getTransactionByHash", "tx"],
		["eth_getBlockByNumber", "block"],
		["eth_getBlockReceipts", "heavy"],
		["eth_estimateGas", "light"],
		["eth_chainId", "light"],
	])("maps %s to %s", (method, cell) => {
		expect(rpcMethodClass(method)).toBe(cell);
	});
});

type Step = readonly [
	atMs: number,
	result: HealthOutcome | "probe-ok" | "probe-fail",
	state: RpcBreakerState,
];

describe("endpoint breaker", () => {
	const cases: ReadonlyArray<readonly [string, readonly Step[]]> = [
		["one hard failure only lowers the score", [[0, HARD, "closed"]]],
		[
			"two hard failures 11 s apart stay closed",
			[
				[0, HARD, "closed"],
				[11_000, HARD, "closed"],
			],
		],
		[
			"a success between hard failures resets the streak",
			[
				[0, HARD, "closed"],
				[1, GOOD, "closed"],
				[2, HARD, "closed"],
			],
		],
		[
			"two hard failures within 10 s open for 2 s",
			[
				[0, HARD, "closed"],
				[5_000, HARD, "open"],
				[6_999, GOOD, "open"],
				[7_000, GOOD, "half-open"],
			],
		],
		[
			"three probe successes close it",
			[
				[0, HARD, "closed"],
				[1, HARD, "open"],
				[2_001, "probe-ok", "half-open"],
				[2_002, "probe-ok", "half-open"],
				[2_003, "probe-ok", "closed"],
			],
		],
		[
			"a probe failure reopens with doubled duration",
			[
				[0, HARD, "closed"],
				[1, HARD, "open"],
				[2_001, "probe-fail", "open"],
				[6_000, GOOD, "open"],
				[6_001, GOOD, "half-open"],
			],
		],
		[
			"one hard failure during the ramp reopens",
			[
				[0, HARD, "closed"],
				[1, HARD, "open"],
				[2_001, "probe-ok", "half-open"],
				[2_002, "probe-ok", "half-open"],
				[2_003, "probe-ok", "closed"],
				[20_000, HARD, "open"],
			],
		],
		[
			"a decayed failure ratio of one half opens without a streak",
			[
				[0, GOOD, "closed"],
				[1, HARD, "closed"],
				[2, GOOD, "closed"],
				[3, HARD, "closed"],
				[4, GOOD, "closed"],
				[5, HARD, "open"],
			],
		],
	];

	it.each(cases)("%s", (_name, steps) => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"]);
		for (const [atMs, result, state] of steps) {
			clock.advance(atMs - clock.now());
			if (result === "probe-ok") outcome(book, GOOD, true);
			else if (result === "probe-fail") outcome(book, HARD, true);
			else outcome(book, result);
			expect(book.breaker("a").state).toBe(state);
		}
	});

	it("drops weight to 0.44 after one failure and ramps back linearly after closing", () => {
		const clock = new FakeClock();
		const { book, events } = createHealthBook(clock, ["a", "b"], { halfLifeMs: 1 });
		outcome(book, HARD);
		expect(book.weight("a", "light")).toBeCloseTo(4 / 9);
		outcome(book, HARD);
		clock.advance(2_000);
		for (let probe = 0; probe < 3; probe++) outcome(book, GOOD, book.availability("a", "light").ok);
		clock.advance(100_000);
		// halfLifeMs 1 has decayed every count away, so only the ramp shapes the weight.
		expect(book.weight("a", "light")).toBe(1);
		expect(events.map((event) => event.transition)).toEqual([
			"breaker-open",
			"breaker-half-open",
			"breaker-closed",
		]);
	});

	it("ramps rampFactor 0.1 -> 1 over 30 s", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"]);
		outcome(book, HARD);
		outcome(book, HARD);
		clock.advance(2_000);
		for (let probe = 0; probe < 3; probe++) outcome(book, GOOD, true);
		expect(book.rampFactor("a")).toBeCloseTo(0.1);
		clock.advance(15_000);
		expect(book.rampFactor("a")).toBeCloseTo(0.55);
		clock.advance(15_000);
		expect(book.rampFactor("a")).toBe(1);
	});

	it("escalates reopen-within-60s and forces the max after three opens in 60 s", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"], { rampMs: 1 });
		const cycle = () => {
			outcome(book, HARD);
			outcome(book, HARD);
			const duration = book.breaker("a").openUntilMs - clock.now();
			clock.advance(duration);
			for (let probe = 0; probe < 3; probe++) outcome(book, GOOD, true);
			clock.advance(10);
			return duration;
		};
		expect(cycle()).toBe(2_000);
		expect(cycle()).toBe(4_000);
		expect(cycle()).toBe(8_000);
		expect(cycle()).toBe(300_000);
	});

	it("doubles the open window across failed probes without the flap maximum", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"]);
		outcome(book, HARD);
		outcome(book, HARD);
		const windows: number[] = [];
		for (let probe = 0; probe < 5; probe++) {
			const duration = book.breaker("a").openUntilMs - clock.now();
			windows.push(duration);
			clock.advance(duration);
			outcome(book, HARD, book.availability("a", "light").ok);
		}
		expect(windows).toEqual([2_000, 4_000, 8_000, 16_000, 32_000]);
	});

	it("resets the exponent after 120 s closed", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"], { rampMs: 1 });
		outcome(book, HARD);
		outcome(book, HARD);
		clock.advance(2_000);
		outcome(book, HARD, true);
		clock.advance(4_000);
		for (let probe = 0; probe < 3; probe++) outcome(book, GOOD, true);
		clock.advance(120_000);
		outcome(book, HARD);
		outcome(book, HARD);
		expect(book.breaker("a").openUntilMs - clock.now()).toBe(2_000);
	});

	it("allows one probe at a time and re-qualifies sends after two light probes", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"]);
		outcome(book, HARD);
		outcome(book, HARD);
		clock.advance(2_000);
		expect(book.availability("a", "send").ok).toBe(false);
		const probe = book.begin("a", "light", true);
		expect(book.availability("a", "light").ok).toBe(false);
		book.report(probe, GOOD);
		outcome(book, GOOD, true);
		expect(book.availability("a", "send")).toEqual({ ok: true, probe: false });
		expect(book.breaker("a").state).toBe("half-open");
	});

	it("frees a probe slot that never reports after its TTL", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"], { probeTtlMs: 500 });
		outcome(book, HARD);
		outcome(book, HARD);
		clock.advance(2_000);
		book.begin("a", "light", true);
		expect(book.availability("a", "light").ok).toBe(false);
		clock.advance(500);
		expect(book.availability("a", "light")).toEqual({ ok: true, probe: true });
	});

	it("does not count an unknown-block miss or a cancellation as a failure", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["a"]);
		outcome(book, { kind: "neutral" });
		outcome(book, { kind: "none" });
		outcome(book, { kind: "neutral" });
		expect(book.consecutiveFailures("a")).toBe(0);
		expect(book.score("a", "light")).toBe(1);
	});
});
