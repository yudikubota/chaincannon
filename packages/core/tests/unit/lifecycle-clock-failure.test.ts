import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError } from "../../src/error-classes.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("maintenance clock failures", () => {
	it("stops after three consecutive failed sleeps instead of spinning indefinitely", async () => {
		const f = lifecycleFixture({ replacement: { afterMs: 5, repairIntervalMs: 5 } });
		await f.cannon.send(REQUEST);
		await flush();
		let failedSleeps = 0;
		const ordinary = f.clock.sleep.bind(f.clock);
		vi.spyOn(f.clock, "sleep").mockImplementation((input) => {
			if (input.durationMs !== 5 || failedSleeps >= 20) return ordinary(input);
			failedSleeps++;
			return Promise.reject(
				new InvalidTransactionError({ field: "clock.sleep", reason: "invalid" }),
			);
		});
		f.clock.advance(5);
		await flush();
		expect(failedSleeps).toBe(3);
		expect(f.diagnostic).toHaveBeenCalled();
		await flush();
		expect(failedSleeps).toBe(3);
		await f.cannon.close({ mode: "cancel" });
	});

	it("resets the consecutive failure budget after a successful sleep", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 0 },
		});
		await f.cannon.send(REQUEST);
		await flush();
		let failuresLeft = 2;
		let failedSleeps = 0;
		const ordinary = f.clock.sleep.bind(f.clock);
		vi.spyOn(f.clock, "sleep").mockImplementation((input) => {
			if (input.durationMs !== 5 || failuresLeft === 0) return ordinary(input);
			failuresLeft--;
			failedSleeps++;
			return Promise.reject(
				new InvalidTransactionError({ field: "clock.sleep", reason: "invalid" }),
			);
		});
		f.clock.advance(5);
		await flush();
		expect(failedSleeps).toBe(2);
		failuresLeft = 2;
		f.clock.advance(5);
		await flush();
		expect(failedSleeps).toBe(4);
		const previous = vi.mocked(f.broadcaster.broadcast).mock.calls.length;
		f.clock.advance(5);
		await flush();
		expect(vi.mocked(f.broadcaster.broadcast).mock.calls.length).toBeGreaterThan(previous);
		await f.cannon.close({ mode: "cancel" });
	});
});
