import { describe, expect, it, vi } from "vitest";
import {
	InvalidTransactionError,
	SubmissionFailedError,
	UnreconciledWalletError,
} from "../../src/error-classes.js";
import type { NonceReservation } from "../../src/nonce-ledger-types.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";
import { expectWalletStillPaused } from "./lifecycle-paused.js";

function pendingReservation() {
	const f = lifecycleFixture({ replacement: { afterMs: 50, repairIntervalMs: 5 } });
	const pending = deferred<NonceReservation>();
	const started = deferred<NonceReservation>();
	const original = vi.mocked(f.ledger.reserve).getMockImplementation();
	vi.mocked(f.ledger.reserve).mockImplementationOnce(async (input) => {
		if (!original)
			throw new InvalidTransactionError({ field: "fixture.reserve", reason: "missing" });
		started.resolve(await original(input));
		return pending.promise;
	});
	return { f, pending, started };
}

describe("late nonce reservation ownership", () => {
	it("retains a cancelled operation until its late reservation can be released and retried", async () => {
		const { f, pending, started } = pendingReservation();
		const caller = new AbortController();
		const sending = f.cannon.send(REQUEST, {
			operationId: "cancel-during-reserve",
			wallet: TEST_ADDRESS,
			signal: caller.signal,
		});
		const reservation = await started.promise;
		vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValueOnce(
			new UnreconciledWalletError({
				wallet: reservation,
				latestNonce: reservation.nonce,
				pendingNonce: reservation.nonce + 1,
				timeoutMs: 10,
			}),
		);
		caller.abort();
		await expect(sending).rejects.toBeInstanceOf(SubmissionFailedError);
		expect(f.cannon.getOperation("cancel-during-reserve")?.phase).toBe("prepared");
		await expectWalletStillPaused(f);
		pending.resolve(reservation);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		f.clock.advance(5);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		expect(f.cannon.getOperation("cancel-during-reserve")?.phase).toBe("failed-before-broadcast");
		const next = await f.cannon.send(REQUEST, { wallet: TEST_ADDRESS });
		expect(next.nonce).toBe(reservation.nonce);
		await f.cannon.close({ mode: "cancel" });
	});

	it("bounds close while reserve remains pending and avoids late store mutation", async () => {
		const { f, pending, started } = pendingReservation();
		const caller = new AbortController();
		const sending = f.cannon.send(REQUEST, {
			operationId: "close-during-reserve",
			signal: caller.signal,
		});
		const reservation = await started.promise;
		caller.abort();
		await expect(sending).rejects.toBeInstanceOf(SubmissionFailedError);
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
		await flush();
		f.clock.advance(10);
		await flush();
		expect((await closing).complete).toBe(false);
		const before = f.cannon.getOperation("close-during-reserve");
		pending.resolve(reservation);
		await flush();
		expect(f.cannon.getOperation("close-during-reserve")).toEqual(before);
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
	});
});
