import { describe, expect, it } from "vitest";
import { runSharedRead, waitForShared } from "../../src/defaults/transaction-preparer-control.js";
import { DEFAULT_RPC_TIMEOUT_MS } from "../../src/defaults-constants.js";
import { DeadlineExceededError, InvalidTransactionError } from "../../src/error-classes.js";
import type { OperationControl } from "../../src/interfaces/cancellation.js";
import { FakeClock } from "../support/fake-clock.js";

describe("preparer shared control", () => {
	it("bounds a hung underlying read independently of callers", async () => {
		const clock = new FakeClock();
		let readControl: OperationControl | undefined;
		const pending = runSharedRead(clock, async (control) => {
			readControl = control;
			return new Promise<never>(() => undefined);
		});
		expect(readControl?.deadlineMs).toBe(DEFAULT_RPC_TIMEOUT_MS);
		expect(readControl?.signal.aborted).toBe(false);
		clock.advance(DEFAULT_RPC_TIMEOUT_MS);
		await expect(pending).rejects.toBeInstanceOf(DeadlineExceededError);
		expect(readControl?.signal.aborted).toBe(true);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("rejects an infinite caller deadline before creating a wait", async () => {
		const clock = new FakeClock();
		await expect(
			waitForShared(
				Promise.resolve(1),
				{
					signal: new AbortController().signal,
					deadlineMs: Number.POSITIVE_INFINITY,
				},
				clock,
			),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		expect(clock.pendingSleeps()).toBe(0);
	});
});
