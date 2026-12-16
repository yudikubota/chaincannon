import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError, SubmissionFailedError } from "../../src/error-classes.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

function delayedBroadcastFixture() {
	const fixture = lifecycleFixture({ preparationTimeoutMs: 30, broadcastRetry: { timeoutMs: 30 } });
	const prepare = vi.mocked(fixture.preparer.prepare).getMockImplementation();
	if (!prepare) throw new InvalidTransactionError({ field: "fixture.prepare", reason: "missing" });
	vi.mocked(fixture.preparer.prepare).mockImplementation(async (input) => {
		fixture.clock.advance(25);
		return prepare(input);
	});
	const proceed = deferred<void>();
	let wireCalls = 0;
	vi.mocked(fixture.broadcaster.broadcast).mockImplementation(async (input) => {
		await proceed.promise;
		const result = await fixture.accepted(input);
		wireCalls++;
		return result;
	});
	return { ...fixture, proceed, wireCalls: () => wireCalls };
}

describe("ChainCannon broadcast budget", () => {
	it("starts a fresh broadcast deadline after preparation consumes most of its budget", async () => {
		const f = delayedBroadcastFixture();
		const sending = f.cannon.send(REQUEST, { operationId: "fresh-budget" });
		await flush();
		const input = vi.mocked(f.broadcaster.broadcast).mock.calls[0]![0];
		expect(f.clock.now()).toBe(25);
		expect(input.control.deadlineMs).toBe(55);
		f.clock.advance(10);
		await flush();
		expect(input.control.signal.aborted).toBe(false);
		f.proceed.resolve();
		const ref = await sending;
		await flush();
		expect(f.clock.now()).toBeGreaterThan(30);
		expect(f.wireCalls()).toBe(1);
		await f.confirm(ref.operationId);
		expect((await f.cannon.close()).complete).toBe(true);
	});

	it("keeps caller cancellation connected to the replacement broadcast scope", async () => {
		const f = delayedBroadcastFixture();
		const controller = new AbortController();
		const sending = f.cannon.send(REQUEST, {
			operationId: "cancel-fresh-budget",
			signal: controller.signal,
		});
		const rejected = expect(sending).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		const input = vi.mocked(f.broadcaster.broadcast).mock.calls[0]![0];
		expect(input.control.deadlineMs).toBe(55);
		controller.abort();
		await rejected;
		expect(input.control.signal.aborted).toBe(true);
		f.proceed.resolve();
		await flush();
		expect(f.wireCalls()).toBe(0);
		expect(f.ledger.commit).not.toHaveBeenCalled();
		await f.cannon.close({ mode: "cancel" });
	});

	it("seals the fresh scope before a delayed broadcast can resume after close", async () => {
		const f = delayedBroadcastFixture();
		const sending = f.cannon.send(REQUEST, { operationId: "close-fresh-budget" });
		const rejected = expect(sending).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		const input = vi.mocked(f.broadcaster.broadcast).mock.calls[0]![0];
		expect(input.control.deadlineMs).toBe(55);
		const closed = await f.cannon.close({ mode: "cancel" });
		await rejected;
		expect(input.control.signal.aborted).toBe(true);
		expect(closed.unresolved).toEqual([]);
		f.proceed.resolve();
		await flush();
		expect(f.wireCalls()).toBe(0);
		expect(f.ledger.commit).not.toHaveBeenCalled();
		expect(f.clock.pendingSleeps()).toBe(0);
	});
});

describe("ChainCannon immutable notifications", () => {
	it("protects nested submitted, included and final payloads from earlier observers", async () => {
		const f = lifecycleFixture();
		const attempts: boolean[] = [];
		const observed: string[] = [];
		f.cannon.on("submitted", (event) => {
			attempts.push(Reflect.set(event.endpoint, "endpointId", "tampered"));
			attempts.push(Reflect.set(event.ref.hashes, "0", "0xbad"));
		});
		f.cannon.on("submitted", (event) => {
			expect(Object.isFrozen(event)).toBe(true);
			expect(Object.isFrozen(event.endpoint)).toBe(true);
			expect(event.endpoint.endpointId).toBe("fake-rpc");
			expect(event.ref.hashes[0]).toBe(event.hash);
			observed.push("submitted");
		});
		f.cannon.on("included", (event) => {
			attempts.push(Reflect.set(event.inclusion.receipt, "blockHash", "0xbad"));
		});
		f.cannon.on("included", (event) => {
			expect(Object.isFrozen(event.inclusion)).toBe(true);
			expect(Object.isFrozen(event.inclusion.receipt)).toBe(true);
			expect(event.inclusion.receipt.blockHash).toBe("0xdef");
			observed.push("included");
		});
		f.cannon.on("confirmed", (event) => {
			attempts.push(Reflect.set(event.finality.receipt, "gasUsed", 0n));
			attempts.push(Reflect.set(event.finality.observedHead, "number", 999));
		});
		f.cannon.on("confirmed", (event) => {
			expect(Object.isFrozen(event.finality)).toBe(true);
			expect(Object.isFrozen(event.finality.receipt)).toBe(true);
			expect(event.finality.receipt.gasUsed).toBe(21_000n);
			expect(event.finality.observedHead.number).toBe(10);
			observed.push("confirmed");
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "frozen-payloads" });
		await f.confirm(ref.operationId);
		await flush();
		expect(attempts).toEqual([false, false, false, false, false]);
		expect(observed).toEqual(["submitted", "included", "confirmed"]);
		expect(f.diagnostic).not.toHaveBeenCalled();
		expect((await f.cannon.waitForConfirmation(ref)).finality.receipt.gasUsed).toBe(21_000n);
		await f.cannon.close();
	});
});
