import { describe, expect, it, vi } from "vitest";
import { QuoteExpiredError } from "../../src/error-classes.js";
import { FakeContractError } from "../support/fake-errors.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("wallet quote refresh under a long queue", () => {
	it("retains the turn after prepare detects a stale quote and releases its unexposed nonce", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(
			new QuoteExpiredError({ operationId: "requote", expiresAtEpochMs: 0, observedAtEpochMs: 1 }),
		);
		const ref = await f.cannon.send(REQUEST, { operationId: "requote" });
		expect(ref.nonce).toBe(0);
		expect(f.preparer.quote).toHaveBeenCalledTimes(2);
		expect(f.ledger.reserve).toHaveBeenCalledTimes(2);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		await f.cannon.close({ mode: "cancel" });
	});

	it("requotes fees with the operation's own gas estimate instead of estimating again", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(
			new QuoteExpiredError({ operationId: "requote", expiresAtEpochMs: 0, observedAtEpochMs: 1 }),
		);
		await f.cannon.send(REQUEST, { operationId: "requote" });
		const requests = vi.mocked(f.preparer.quote).mock.calls.map(([input]) => input.request);
		expect(requests).toHaveLength(2);
		expect(requests[0]?.gas).toBeUndefined();
		const firstGas = (await vi.mocked(f.preparer.quote).mock.results[0]?.value)?.intent.gas;
		expect(firstGas).toBeDefined();
		expect(requests[1]).toEqual({ ...requests[0], gas: firstGas });
		await f.cannon.close({ mode: "cancel" });
	});

	it("requotes with the pre-policy estimate so a multiplying policy does not compound", async () => {
		const f = lifecycleFixture();
		const quote = vi.mocked(f.preparer.quote).getMockImplementation();
		if (!quote) throw new FakeContractError("quote fake missing");
		vi.mocked(f.preparer.quote).mockImplementation(async (input) => {
			const result = await quote(input);
			const proposed = input.request.gas ?? 50_000n;
			return { ...result, proposedGas: proposed, intent: { ...result.intent, gas: proposed * 2n } };
		});
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(
			new QuoteExpiredError({ operationId: "requote", expiresAtEpochMs: 0, observedAtEpochMs: 1 }),
		);
		await f.cannon.send(REQUEST, { operationId: "requote" });
		const gas = vi.mocked(f.preparer.quote).mock.calls.map(([input]) => input.request.gas);
		expect(gas).toEqual([undefined, 50_000n]);
		await f.cannon.close({ mode: "cancel" });
	});

	it("sends 200 queued operations with quotes shorter than one broadcast turn", async () => {
		const f = lifecycleFixture({
			maxInFlight: 200,
			maxTrackedOperations: 200,
			maxQueuedSubmissions: 200,
			admissionTimeoutMs: 30_000,
			preparationTimeoutMs: 30_000,
		});
		const quote = vi.mocked(f.preparer.quote).getMockImplementation();
		if (!quote) throw new FakeContractError("quote fake missing");
		vi.mocked(f.preparer.quote).mockImplementation(async (input) => {
			const result = await quote(input);
			return { ...result, quote: { ...result.quote, expiresAtMs: f.clock.now() + 2 } };
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementation(async (input) => {
			const result = await f.accepted(input);
			f.clock.advance(5);
			return result;
		});
		const refs = await Promise.all(
			Array.from({ length: 200 }, (_, index) =>
				f.cannon.send(REQUEST, { operationId: `queued-${index}` }),
			),
		);
		expect(refs).toHaveLength(200);
		expect(new Set(refs.map((ref) => ref.nonce)).size).toBe(200);
		expect(f.preparer.quote).toHaveBeenCalledTimes(399);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(200);
		await f.cannon.close({ mode: "cancel" });
	});

	it("drops the refresh ticket when a requote outlives one quote lifetime", async () => {
		const f = lifecycleFixture({ maxInFlight: 2, maxTrackedOperations: 2, feeQuoteTtlMs: 50 });
		const quote = vi.mocked(f.preparer.quote).getMockImplementation();
		if (!quote) throw new FakeContractError("quote fake missing");
		const slowRequote = deferred<void>();
		let slowCalls = 0;
		vi.mocked(f.preparer.quote).mockImplementation(async (input) => {
			const result = await quote(input);
			if (input.operationId !== "slow") return result;
			slowCalls++;
			if (slowCalls === 1) return { ...result, quote: { ...result.quote, expiresAtMs: 0 } };
			await slowRequote.promise;
			return result;
		});
		const slow = f.cannon.send(REQUEST, { operationId: "slow" });
		await flush();
		const other = f.cannon.send(REQUEST, { operationId: "other" });
		await flush();
		expect(slowCalls).toBe(2);
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		f.clock.advance(50);
		const otherRef = await other;
		expect(otherRef.nonce).toBe(0);
		slowRequote.resolve();
		const slowRef = await slow;
		expect(slowRef.nonce).toBe(1);
		await f.cannon.close({ mode: "cancel" });
	});
});
