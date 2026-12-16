import { describe, expect, it, vi } from "vitest";
import {
	ConfigurationError,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "../../src/error-classes.js";
import { BOUNDARIES, boundaryFixture } from "./lifecycle-close-fixture.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("ChainCannon shutdown", () => {
	it.each([Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects invalid close timeout %s before changing lifecycle state",
		async (timeoutMs) => {
			const f = lifecycleFixture();
			await f.cannon.init();
			await expect(f.cannon.close({ timeoutMs })).rejects.toBeInstanceOf(ConfigurationError);
			expect(f.cannon.state).toBe("open");
			expect(f.tracker.stop).not.toHaveBeenCalled();
			expect((await f.cannon.close()).complete).toBe(true);
		},
	);

	it("settles an unexposed sender by the close deadline even if nonce release stalls", async () => {
		const f = boundaryFixture("checkpoint");
		await f.reached.promise;
		const release = deferred<void>();
		vi.mocked(f.ledger.releaseUnbroadcast).mockImplementationOnce(() => release.promise);
		let settled = false;
		const outcome = f.outcome.then((value) => {
			settled = true;
			return value;
		});
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
		await flush();
		f.clock.advance(10);
		await closing;
		await flush();
		expect(settled).toBe(true);
		const result = await outcome;
		expect(result.kind).toBe("failed");
		if (result.kind === "failed") expect(result.error).toBeInstanceOf(SubmissionFailedError);
		release.resolve();
		f.paused.resolve();
		await flush();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
	});

	it("does not reopen after a cancelled initialization finishes late", async () => {
		const f = lifecycleFixture();
		const initial = deferred<Awaited<ReturnType<typeof f.ledger.initialize>>>();
		vi.mocked(f.ledger.initialize).mockImplementationOnce(() => initial.promise);
		const starting = f.cannon.init().catch((error: unknown) => error);
		await flush();
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
		await flush();
		f.clock.advance(10);
		await closing;
		initial.resolve(f.ledger.snapshot({ chainId: 1, address: f.signer.address }));
		await starting;
		await flush();
		expect(f.cannon.state).toBe("closed");
		expect(f.tracker.start).not.toHaveBeenCalled();
	});

	it.each(BOUNDARIES)(
		"cancels at the %s boundary and never broadcasts after close returns",
		async (boundary) => {
			const f = boundaryFixture(boundary);
			await f.reached.promise;
			const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
			await flush();
			f.clock.advance(10);
			await flush();
			const result = await closing;
			expect(f.cannon.state).toBe("closed");
			const callsAtClose = vi.mocked(f.broadcaster.broadcast).mock.calls.length;
			f.paused.resolve();
			await flush();
			expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(callsAtClose);
			const outcome = await f.outcome;
			if (["broadcast", "commit", "evidence"].includes(boundary)) {
				expect(result.unresolved).toHaveLength(1);
				expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
				if (outcome.kind === "failed") expect(outcome.error).toBeInstanceOf(SubmissionUnknownError);
				return;
			}
			expect(outcome.kind).toBe("failed");
			if (outcome.kind === "failed") expect(outcome.error).toBeInstanceOf(SubmissionFailedError);
			expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
			expect(result.unresolved).toHaveLength(0);
			if (["reserve", "prepare", "checkpoint"].includes(boundary))
				expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		},
	);

	it.each(BOUNDARIES)(
		"drains an admitted operation paused at the %s boundary",
		async (boundary) => {
			const f = boundaryFixture(boundary);
			await f.reached.promise;
			let closed = false;
			const closing = f.cannon.close({ mode: "drain", timeoutMs: 100 }).then((result) => {
				closed = true;
				return result;
			});
			await flush();
			expect(closed).toBe(false);
			f.paused.resolve();
			await flush();
			expect((await f.sending).operationId).toBe("boundary");
			await f.confirm("boundary");
			expect((await closing).complete).toBe(true);
			expect(f.ledger.settle).toHaveBeenCalledOnce();
			expect(f.cannon.state).toBe("closed");
		},
	);

	it("coalesces concurrent close calls and tears each component down once", async () => {
		const f = lifecycleFixture();
		const cleanup = vi.fn(async () => {});
		f.cannon.use(() => cleanup);
		await f.cannon.init();
		const [a, b] = await Promise.all([
			f.cannon.close({ mode: "cancel" }),
			f.cannon.close({ mode: "drain" }),
		]);
		expect(a).toEqual(b);
		expect(cleanup).toHaveBeenCalledOnce();
		expect(f.tracker.stop).toHaveBeenCalledOnce();
		expect(f.rpc.health()[0].state).toBe("quarantined");
	});

	it("drain timeout returns unresolved records and rejects outstanding waits as unknown", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "drain-timeout" });
		const rejected = expect(f.cannon.waitForConfirmation(ref)).rejects.toBeInstanceOf(
			SubmissionUnknownError,
		);
		const closing = f.cannon.close({ mode: "drain", timeoutMs: 20 });
		await flush();
		f.clock.advance(20);
		await flush();
		const result = await closing;
		await rejected;
		expect(result.complete).toBe(false);
		expect(result.unresolved.map((record) => record.ref.operationId)).toEqual([ref.operationId]);
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
	});

	it("rejects new and queued work when drain starts while preserving admitted work", async () => {
		const f = lifecycleFixture({ maxInFlight: 1 });
		const first = await f.cannon.send(REQUEST, { operationId: "admitted" });
		const queued = f.cannon
			.send(REQUEST, { operationId: "queued" })
			.catch((error: unknown) => error);
		await flush();
		const closing = f.cannon.close({ mode: "drain" });
		const afterClose = f.cannon
			.send(REQUEST, { operationId: "new" })
			.catch((error: unknown) => error);
		expect(await queued).toBeInstanceOf(SubmissionFailedError);
		expect(await afterClose).toBeInstanceOf(SubmissionFailedError);
		await f.confirm(first.operationId);
		expect((await closing).complete).toBe(true);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
	});

	it("blocks a broadcaster's delayed beforeInvoke continuation after cancel", async () => {
		const f = lifecycleFixture();
		const continuation = deferred<void>();
		const reached = deferred<void>();
		let wireCalls = 0;
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			reached.resolve();
			await continuation.promise;
			const result = await f.accepted(input);
			wireCalls++;
			return result;
		});
		const pending = f.cannon
			.send(REQUEST, { operationId: "late-invoke" })
			.catch((error: unknown) => error);
		await reached.promise;
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
		await flush();
		f.clock.advance(10);
		await closing;
		continuation.resolve();
		await flush();
		expect(wireCalls).toBe(0);
		expect(await pending).toBeInstanceOf(SubmissionFailedError);
		expect(f.ledger.commit).not.toHaveBeenCalled();
	});
});
