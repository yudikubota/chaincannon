import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError, SubmissionFailedError } from "../../src/error-classes.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("reviewed lifecycle ownership boundaries", () => {
	it.each([0, 1])(
		"releases a reservation resolving %s ms after its deadline before timer delivery",
		async (offset) => {
			const f = lifecycleFixture({ preparationTimeoutMs: 10 });
			const reserve = vi.mocked(f.ledger.reserve).getMockImplementation();
			const now = vi.spyOn(f.clock, "now");
			vi.mocked(f.ledger.reserve).mockImplementationOnce(async (input) => {
				if (!reserve)
					throw new InvalidTransactionError({ field: "fixture.reserve", reason: "missing" });
				const result = await reserve(input);
				now.mockReturnValue(input.control.deadlineMs + offset);
				return result;
			});
			await expect(
				f.cannon.send(REQUEST, { operationId: "deadline-reserve" }),
			).rejects.toBeInstanceOf(SubmissionFailedError);
			await flush();
			now.mockRestore();
			expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
			expect(f.preparer.prepare).not.toHaveBeenCalled();
			const next = await f.cannon.send(REQUEST, { operationId: "reuse-after-deadline" });
			expect(next.nonce).toBe(0);
			await f.cannon.close({ mode: "cancel" });
		},
	);

	it("joins an existing failure release during close instead of releasing the nonce twice", async () => {
		const f = lifecycleFixture();
		const released = deferred<void>();
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(
			new InvalidTransactionError({ field: "signer", reason: "invalid" }),
		);
		vi.mocked(f.ledger.releaseUnbroadcast).mockImplementationOnce(() => released.promise);
		const sending = f.cannon
			.send(REQUEST, { operationId: "release-race" })
			.catch((error: unknown) => error);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		let closed = false;
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 }).then((result) => {
			closed = true;
			return result;
		});
		await flush();
		const returnedBeforeRelease = closed;
		released.resolve();
		await closing;
		await flush();
		expect(returnedBeforeRelease).toBe(false);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		expect(await sending).toBeInstanceOf(SubmissionFailedError);
	});

	it("joins an in-progress final settlement before close reports its outcome", async () => {
		const f = lifecycleFixture();
		const settled = deferred<void>();
		vi.mocked(f.ledger.settle).mockImplementationOnce(() => settled.promise);
		const ref = await f.cannon.send(REQUEST, { operationId: "settle-race" });
		const finalizing = f.confirm(ref.operationId);
		await flush();
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		let closed = false;
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 }).then((result) => {
			closed = true;
			return result;
		});
		await flush();
		const returnedBeforeSettlement = closed;
		settled.resolve();
		await finalizing;
		const result = await closing;
		expect(returnedBeforeSettlement).toBe(false);
		expect(result.unresolved).toEqual([]);
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("final");
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
	});

	it("bounds joining a hung final settlement by the close deadline", async () => {
		const f = lifecycleFixture();
		const settled = deferred<void>();
		vi.mocked(f.ledger.settle).mockImplementationOnce(() => settled.promise);
		const ref = await f.cannon.send(REQUEST, { operationId: "hung-settlement" });
		const finalizing = f.confirm(ref.operationId);
		await flush();
		let closed = false;
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 }).then((result) => {
			closed = true;
			return result;
		});
		await flush();
		const returnedEarly = closed;
		f.clock.advance(10);
		await flush();
		const result = await closing;
		settled.resolve();
		await finalizing;
		expect(returnedEarly).toBe(false);
		expect(result.complete).toBe(false);
		expect(result.unresolved.map((entry) => entry.ref.operationId)).toContain(ref.operationId);
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
	});
});
