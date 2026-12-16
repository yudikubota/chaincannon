import { describe, expect, it } from "vitest";
import { RpcTimeoutError } from "../../src/defaults/json-rpc-errors.js";
import type { HealthBook } from "../../src/defaults/rpc-health-book.js";
import { cellScopedOutcome, healthOutcomeOf } from "../../src/defaults/rpc-health-outcome.js";
import { FakeClock } from "../support/fake-clock.js";
import { createHealthBook } from "../support/health-fixtures.js";

function sample(clock: FakeClock, book: HealthBook, id: string, ms: number, probe = false): void {
	const token = book.begin(id, "send", probe);
	clock.advance(ms);
	book.report(token, { kind: "good" });
}

function warm(clock: FakeClock, book: HealthBook): void {
	for (let index = 0; index < 5; index++) {
		sample(clock, book, "fast", 100);
		sample(clock, book, "peer", 100);
		sample(clock, book, "slow", 800);
	}
}

describe("latency verdicts do not outlive their evidence", () => {
	it("treats latency without samples for 60 s as neutral", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["fast", "peer", "slow"]);
		warm(clock, book);
		expect(book.weight("slow", "send")).toBeLessThan(0.5);
		clock.advance(60_001);
		expect(book.weight("slow", "send")).toBe(1);
		expect(book.cellHealth("slow", "send").srttMs).toBeGreaterThan(700);
	});

	it("forgets latency when the breaker closes after an outage", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["fast", "peer", "slow"]);
		warm(clock, book);
		for (let index = 0; index < 2; index++) {
			const token = book.begin("slow", "light", false);
			book.report(token, { kind: "hard", censored: false });
		}
		expect(book.breaker("slow").state).toBe("open");
		clock.advance(2_000);
		for (let index = 0; index < 3; index++) {
			const token = book.begin("slow", "light", true);
			clock.advance(10);
			book.report(token, { kind: "good" });
		}
		expect(book.breaker("slow").state).toBe("closed");
		expect(book.cellHealth("slow", "send").srttMs).toBeUndefined();
		expect(book.cellHealth("slow", "send").p95EstMs).toBeUndefined();
	});
});

describe("cellScopedOutcome", () => {
	const timeout = new RpcTimeoutError("https://x.example", 1_000);
	const context = { shareExpired: true, cancelled: false };

	it("turns a timed-out heavy read into cell-scoped slowness", () => {
		expect(cellScopedOutcome("heavy", healthOutcomeOf(timeout, context))).toEqual({ kind: "slow" });
	});

	it("keeps light, tx and block timeouts as hard failures so a blackhole still opens", () => {
		for (const cell of ["light", "tx", "block"] as const)
			expect(cellScopedOutcome(cell, healthOutcomeOf(timeout, context))).toEqual({
				kind: "hard",
				censored: true,
			});
	});

	it("keeps a heavy connection failure endpoint-wide", () => {
		const reset = new TypeError("fetch failed");
		expect(cellScopedOutcome("heavy", healthOutcomeOf(reset, context))).toMatchObject({
			kind: "hard",
		});
	});
});
