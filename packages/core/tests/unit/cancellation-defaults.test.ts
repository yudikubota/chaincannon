import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultCancellationFactory } from "../../src/defaults/cancellation-factory.js";
import { raceCancellation } from "../../src/defaults/cancellation-utils.js";
import { SystemClock } from "../../src/defaults/system-clock.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("SystemClock", () => {
	it("reports monotonic durations and epoch metadata separately", () => {
		const clock = new SystemClock();
		expect(clock.now()).toBeGreaterThanOrEqual(0);
		expect(clock.epochMs()).toBeGreaterThan(1_000_000_000_000);
	});

	it("resolves a sleep and removes its abort listener", async () => {
		vi.useFakeTimers();
		const clock = new SystemClock();
		let now = 0;
		vi.spyOn(clock, "now").mockImplementation(() => now);
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const pending = clock.sleep({ durationMs: 10, signal: controller.signal });
		now = 10;
		await vi.advanceTimersByTimeAsync(10);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
		expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
	});

	it("aborts promptly, preserves typed reasons and clears timers", async () => {
		vi.useFakeTimers();
		const clock = new SystemClock();
		const controller = new AbortController();
		const error = new OperationCancelledError({ stage: "tracking", reason: "shutdown" });
		const pending = clock.sleep({ durationMs: 10_000, signal: controller.signal });
		const rejected = expect(pending).rejects.toBe(error);
		controller.abort(error);
		await rejected;
		expect(vi.getTimerCount()).toBe(0);
		await expect(clock.sleep({ durationMs: 0, signal: controller.signal })).rejects.toBe(error);
	});

	it("rejects invalid durations without creating timers", async () => {
		vi.useFakeTimers();
		const clock = new SystemClock();
		for (const durationMs of [-1, Number.NaN, Number.POSITIVE_INFINITY])
			await expect(
				clock.sleep({ durationMs, signal: new AbortController().signal }),
			).rejects.toBeInstanceOf(InvalidTransactionError);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("DefaultCancellationFactory", () => {
	it("aborts at the injected monotonic deadline and removes its sleep", async () => {
		const clock = new FakeClock();
		const scope = new DefaultCancellationFactory({ clock }).create({ deadlineMs: 10 });
		clock.advance(9);
		await Promise.resolve();
		expect(scope.control.signal.aborted).toBe(false);
		clock.advance(1);
		await Promise.resolve();
		expect(scope.control.signal.reason).toBeInstanceOf(DeadlineExceededError);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("shares one parent listener and propagates typed cancellation to active scopes", () => {
		const clock = new FakeClock();
		const parent = new AbortController();
		const factory = new DefaultCancellationFactory({ clock });
		const options = { parentSignal: parent.signal, deadlineMs: 10 };
		const scopes = [factory.create(options), factory.create(options)];
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(1);
		const reason = new OperationCancelledError({ stage: "tracking", reason: "shutdown" });
		parent.abort(reason);
		for (const scope of scopes) expect(scope.control.signal.reason).toBe(reason);
		expect(getEventListeners(parent.signal, "abort")).toEqual([]);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("disposes without aborting work and ignores subsequent parent cancellation", () => {
		const clock = new FakeClock();
		const parent = new AbortController();
		const scope = new DefaultCancellationFactory({ clock }).create({
			parentSignal: parent.signal,
			deadlineMs: 10,
		});
		scope.dispose();
		scope.dispose();
		expect(getEventListeners(parent.signal, "abort")).toEqual([]);
		parent.abort();
		expect(scope.control.signal.aborted).toBe(false);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("handles expired scopes and cancellation before construction without sleeping", () => {
		const clock = new FakeClock();
		const factory = new DefaultCancellationFactory({ clock });
		const expired = factory.create({ deadlineMs: 0 });
		expect(expired.control.signal.reason).toBeInstanceOf(DeadlineExceededError);
		const parent = new AbortController();
		parent.abort("unsafe provider error text");
		const cancelled = factory.create({ parentSignal: parent.signal, deadlineMs: 10 });
		expect(cancelled.control.signal.reason).toBeInstanceOf(OperationCancelledError);
		expect(cancelled.control.signal.reason.message).not.toContain("unsafe");
		expect(clock.pendingSleeps()).toBe(0);
		expect(() => factory.create({ deadlineMs: Number.NaN })).toThrow(InvalidTransactionError);
	});
});

describe("raceCancellation", () => {
	it("removes listeners after task success", async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		expect(
			await raceCancellation({
				task: Promise.resolve(42),
				signal: controller.signal,
				stage: "tracking",
			}),
		).toBe(42);
		expect(remove).toHaveBeenCalledOnce();
	});

	it("observes a non-cooperative task that rejects after cancellation", async () => {
		const controller = new AbortController();
		let rejectTask!: (error: unknown) => void;
		const task = new Promise<void>((_, reject) => {
			rejectTask = reject;
		});
		const pending = raceCancellation({ task, signal: controller.signal, stage: "tracking" });
		const rejected = expect(pending).rejects.toBeInstanceOf(OperationCancelledError);
		controller.abort();
		await rejected;
		rejectTask(new InvalidTransactionError({ field: "late", reason: "invalid" }));
		await Promise.resolve();
	});
});
