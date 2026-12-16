import { describe, expect, it, vi } from "vitest";
import {
	ConfigurationFrozenError,
	InvalidTransactionError,
	SubmissionFailedError,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "../../src/error-classes.js";
import type { TransactionRequest } from "../../src/lifecycle-types.js";
import {
	deferred,
	finality,
	flush,
	inclusion,
	lifecycleFixture,
	REQUEST,
} from "./lifecycle-fixture.js";

describe("ChainCannon lifecycle", () => {
	it("shares initialization and freezes plugin registration", async () => {
		const f = lifecycleFixture();
		await Promise.all([f.cannon.init(), f.cannon.init(), f.cannon.init()]);
		expect(f.ledger.initialize).toHaveBeenCalledOnce();
		expect(f.tracker.start).toHaveBeenCalledOnce();
		expect(() => f.cannon.use(() => undefined)).toThrow(ConfigurationFrozenError);
		await f.cannon.close({ mode: "cancel" });
	});

	it("reserves exactly maxInFlight under a simultaneous burst", async () => {
		const f = lifecycleFixture({ maxInFlight: 2, maxTrackedOperations: 4 });
		const calls = Array.from({ length: 4 }, (_, index) =>
			f.cannon.send(REQUEST, { operationId: `burst-${index}` }),
		);
		await flush();
		expect(f.preparer.quote).toHaveBeenCalledTimes(2);
		expect(f.ledger.reserve).toHaveBeenCalledTimes(2);
		await f.confirm("burst-0");
		await flush();
		expect(f.preparer.quote).toHaveBeenCalledTimes(3);
		await f.confirm("burst-1");
		await flush();
		expect(f.preparer.quote).toHaveBeenCalledTimes(4);
		await Promise.all(calls);
		await f.confirm("burst-2");
		await f.confirm("burst-3");
		expect((await f.cannon.close()).complete).toBe(true);
	});

	it("quotes outside the wallet gate and admits the factory exactly once", async () => {
		const f = lifecycleFixture({ maxInFlight: 2 });
		const firstQuote = deferred<Awaited<ReturnType<typeof f.preparer.quote>>>();
		const ordinaryQuote = vi.mocked(f.preparer.quote).getMockImplementation();
		vi.mocked(f.preparer.quote).mockImplementationOnce(() => firstQuote.promise);
		const factory = vi.fn(() => REQUEST);
		const first = f.cannon.submitFactory({ operationId: "slow", runId: "run", factory });
		await flush();
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		const second = await f.cannon.send(REQUEST, { operationId: "fast" });
		expect(second.nonce).toBe(0);
		const quoteInput = vi.mocked(f.preparer.quote).mock.calls[0][0];
		if (!ordinaryQuote)
			throw new InvalidTransactionError({ field: "fixture.quote", reason: "missing" });
		firstQuote.resolve(await ordinaryQuote(quoteInput));
		expect((await first).nonce).toBe(1);
		expect(factory).toHaveBeenCalledOnce();
		await f.cannon.close({ mode: "cancel" });
	});

	it("accepts and finalizes an early receipt before broadcast returns", async () => {
		const f = lifecycleFixture();
		const response = deferred<void>();
		vi.mocked(f.broadcaster.broadcast).mockImplementation(async (input) => {
			const result = await f.accepted(input);
			await f.confirm(input.ref.operationId);
			await response.promise;
			return result;
		});
		const pending = f.cannon.sendAndWait(REQUEST, { operationId: "early" });
		await flush();
		expect(f.cannon.getOperation("early")?.phase).toBe("final");
		expect((await pending).operationId).toBe("early");
		response.resolve();
		await flush();
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		expect(f.cannon.getOperation("early")?.phase).toBe("final");
		await f.cannon.close();
	});

	it("isolates throwing and rejecting observers after bookkeeping", async () => {
		const f = lifecycleFixture();
		const failure = new InvalidTransactionError({ field: "observer", reason: "invalid" });
		const observed: string[] = [];
		f.cannon.on("submitted", () => {
			throw failure;
		});
		f.cannon.on("confirmed", async (event) => {
			observed.push(f.cannon.getOperation(event.operationId)?.phase ?? "missing");
			throw failure;
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "observers" });
		const wait = f.cannon.waitForConfirmation(ref);
		await f.confirm(ref.operationId);
		expect((await wait).hash).toBe(ref.hashes[0]);
		await flush();
		expect(observed).toEqual(["final"]);
		expect(f.diagnostic).toHaveBeenCalledTimes(2);
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("releases a failed signing reservation before the next operation reuses it", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(
			new InvalidTransactionError({ field: "signature", reason: "invalid" }),
		);
		await expect(f.cannon.send(REQUEST, { operationId: "bad-signature" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		const next = await f.cannon.send(REQUEST, { operationId: "reuse" });
		expect(next.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("returns typed reversion without issuing a new nonce", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "revert" });
		const wait = f.cannon.waitForConfirmation(ref);
		const rejected = expect(wait).rejects.toBeInstanceOf(TransactionRevertedError);
		let current = f.tracking(ref.operationId);
		const evidence = inclusion(ref.hashes[0]);
		await f.observe({
			kind: "included",
			operationId: ref.operationId,
			expectedRevision: current.revision,
			hash: ref.hashes[0],
			evidence: { ...evidence, receipt: { ...evidence.receipt, status: 0 } },
		});
		current = f.tracking(ref.operationId);
		const canonical = finality(ref.hashes[0]);
		await f.observe({
			kind: "final",
			operationId: ref.operationId,
			expectedRevision: current.revision,
			hash: ref.hashes[0],
			evidence: { ...canonical, receipt: { ...canonical.receipt, status: 0 } },
		});
		await rejected;
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		await f.cannon.close();
	});

	it("rejects checkpoint failure before exposing bytes", async () => {
		const checkpoint = vi.fn(async () => {
			throw new InvalidTransactionError({ field: "checkpoint", reason: "invalid" });
		});
		const f = lifecycleFixture({ controlHooks: [{ beforeBroadcast: checkpoint }] });
		await expect(f.cannon.send(REQUEST, { operationId: "checkpoint" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		expect(checkpoint).toHaveBeenCalledOnce();
		expect(f.ledger.commit).not.toHaveBeenCalled();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("rejects managed nonce overrides at runtime", async () => {
		const f = lifecycleFixture();
		const request: TransactionRequest & { nonce: number } = { ...REQUEST, nonce: 99 };
		await expect(f.cannon.send(request)).rejects.toBeInstanceOf(SubmissionFailedError);
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		await f.cannon.close();
	});

	it("replays a final result without another broadcast or subscription race", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "replay" });
		await f.confirm(ref.operationId);
		expect(f.cannon.getOperation(ref.operationId)).toMatchObject({
			phase: "final",
			ref,
			attempts: [],
			broadcastInvocationCount: 0,
		});
		const [a, b] = await Promise.all([
			f.cannon.waitForConfirmation(ref),
			f.cannon.waitForConfirmation(ref),
		]);
		expect(a).toEqual(b);
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("wait cancellation affects one waiter without stopping transaction tracking", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "wait-cancel" });
		const controller = new AbortController();
		const cancelled = expect(
			f.cannon.waitForConfirmation(ref, { signal: controller.signal }),
		).rejects.toBeInstanceOf(SubmissionUnknownError);
		const surviving = f.cannon.waitForConfirmation(ref);
		controller.abort();
		await cancelled;
		await f.confirm(ref.operationId);
		expect((await surviving).operationId).toBe(ref.operationId);
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		await f.cannon.close();
	});
});
