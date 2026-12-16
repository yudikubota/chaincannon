import { describe, expect, it, vi } from "vitest";
import { DuplicateOperationError, SubmissionFailedError } from "../../src/error-classes.js";
import { AdvancedChainCannon as ChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("duplicate operation IDs", () => {
	it("wins the same-turn race before tracked capacity can reject the second call", async () => {
		const f = lifecycleFixture({ maxTrackedOperations: 1 });
		const first = f.cannon.send(REQUEST, { operationId: "simultaneous" });
		const second = f.cannon.send(REQUEST, { operationId: "simultaneous" });
		const duplicate = await second.catch((error: unknown) => error);
		expect(duplicate).toBeInstanceOf(DuplicateOperationError);
		expect((duplicate as DuplicateOperationError).ref).toBeUndefined();
		expect((await first).operationId).toBe("simultaneous");
		expect(f.preparer.quote).toHaveBeenCalledOnce();
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		await f.cannon.close({ mode: "cancel" });
	});

	it("rejects a duplicate directly while the first ID is queued for admission", async () => {
		const f = lifecycleFixture({ maxInFlight: 1, maxQueuedSubmissions: 1 });
		const holder = await f.cannon.send(REQUEST, { operationId: "holder" });
		const queued = f.cannon.send(REQUEST, { operationId: "queued" });
		await flush();
		expect(f.cannon.getOperation("queued")).toBeUndefined();
		const duplicate = await f.cannon
			.send(REQUEST, { operationId: "queued" })
			.catch((error: unknown) => error);
		expect(duplicate).toBeInstanceOf(DuplicateOperationError);
		expect(duplicate).toMatchObject({ details: { operationId: "queued" }, ref: undefined });
		expect(f.preparer.quote).toHaveBeenCalledOnce();
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		await f.confirm(holder.operationId);
		expect((await queued).operationId).toBe("queued");
		await f.cannon.close({ mode: "cancel" });
	});

	it("releases a queued ID after admission timeout so the same ID can retry", async () => {
		const f = lifecycleFixture({ maxInFlight: 1, admissionTimeoutMs: 5 });
		const holder = await f.cannon.send(REQUEST, { operationId: "timeout-holder" });
		const timed = f.cannon.send(REQUEST, { operationId: "retryable" });
		const rejected = expect(timed).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		f.clock.advance(5);
		await rejected;
		const retry = f.cannon.send(REQUEST, { operationId: "retryable" });
		await flush();
		await f.confirm(holder.operationId);
		expect((await retry).operationId).toBe("retryable");
		await f.cannon.close({ mode: "cancel" });
	});

	it("detects a preparing record before quote through all submission entry points", async () => {
		const f = lifecycleFixture();
		const request = deferred<typeof REQUEST>();
		const first = f.cannon.submitFactory({
			operationId: "preparing",
			runId: "run",
			factory: () => request.promise,
		});
		await flush();
		expect(f.cannon.getOperation("preparing")?.phase).toBe("preparing");
		const duplicates = await Promise.all([
			f.cannon.send(REQUEST, { operationId: "preparing" }).catch((error: unknown) => error),
			f.cannon.sendAndWait(REQUEST, { operationId: "preparing" }).catch((error: unknown) => error),
			f.cannon
				.submitFactory({ operationId: "preparing", runId: "run", factory: () => REQUEST })
				.catch((error: unknown) => error),
		]);
		for (const duplicate of duplicates) {
			expect(duplicate).toBeInstanceOf(DuplicateOperationError);
			expect((duplicate as DuplicateOperationError).ref).toBeUndefined();
		}
		expect(f.preparer.quote).not.toHaveBeenCalled();
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		request.resolve(REQUEST);
		await first;
		await f.cannon.close({ mode: "cancel" });
	});

	it("includes the existing signed reference without another quote or nonce", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "retained" });
		const duplicate = await f.cannon
			.send(REQUEST, { operationId: "retained" })
			.catch((error: unknown) => error);
		expect(duplicate).toBeInstanceOf(DuplicateOperationError);
		const duplicateRef = (duplicate as DuplicateOperationError).ref;
		expect(duplicateRef).toEqual(ref);
		expect(f.preparer.quote).toHaveBeenCalledOnce();
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(vi.mocked(f.broadcaster.broadcast)).toHaveBeenCalledOnce();
		if (!duplicateRef) return expect.fail("Expected a retained submission reference");
		const waiting = f.cannon.waitForConfirmation(duplicateRef);
		await f.confirm(ref.operationId);
		expect((await waiting).operationId).toBe(ref.operationId);
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps the duplicate reference after the retained terminal record is slimmed", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "terminal-duplicate" });
		await f.confirm(ref.operationId);
		expect(f.cannon.getOperation(ref.operationId)?.attempts).toEqual([]);
		const duplicate = await f.cannon
			.send(REQUEST, { operationId: ref.operationId })
			.catch((error: unknown) => error);
		expect(duplicate).toBeInstanceOf(DuplicateOperationError);
		expect((duplicate as DuplicateOperationError).ref).toEqual(ref);
		await f.cannon.close();
	});

	it("prefers a retained duplicate over close and invalid options on the root class", async () => {
		const f = lifecycleFixture();
		const cannon = new ChainCannon(f.config);
		const ref = await cannon.send(REQUEST, { operationId: "closed-retained" });
		await cannon.close({ mode: "cancel" });
		const duplicate = await Promise.all([
			cannon
				.send(REQUEST, { operationId: ref.operationId, admissionTimeoutMs: 0 })
				.catch((error: unknown) => error),
			cannon
				.sendAndWait(REQUEST, { operationId: ref.operationId, waitTimeoutMs: 0 })
				.catch((error: unknown) => error),
		]);
		for (const error of duplicate) {
			expect(error).toBeInstanceOf(DuplicateOperationError);
			expect((error as DuplicateOperationError).ref).toEqual(ref);
		}
		await expect(cannon.send(REQUEST, { operationId: "new-after-close" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
	});
});
