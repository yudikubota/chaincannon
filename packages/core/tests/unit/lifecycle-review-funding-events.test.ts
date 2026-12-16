import { describe, expect, it, vi } from "vitest";
import type { FundingDecision } from "../../src/interfaces/lifecycle-hooks.js";
import type { IncludedEvent } from "../../src/lifecycle-events.js";
import { fixtureRef, TEST_DESTINATION } from "../support/reliability-fixtures.js";
import { deferred, flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("reviewed lifecycle funding and evidence ownership", () => {
	it("gives execution a fresh broadcast budget after funding takes longer than the old budget", async () => {
		const funded = deferred<FundingDecision>();
		const fundingHook = vi.fn(() => funded.promise);
		const f = lifecycleFixture({
			preparationTimeoutMs: 100,
			trackingTimeoutMs: 100,
			broadcastRetry: { timeoutMs: 5 },
			controlHooks: [{ onFundingRequired: fundingHook }],
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "requires-funding",
				invokedAtMs: 0,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			};
			await input.beforeInvoke(invocation);
			const rejection = {
				code: "insufficient-funds",
				cause: { name: "RpcError", message: "Insufficient funds" },
			} as const;
			const evidence = { ...invocation, kind: "rejected", rejection } as const;
			await input.onEvidence(evidence);
			return { outcome: "definitively-rejected", rejection, evidence: [evidence] };
		});
		const sending = f.cannon.send(REQUEST, { operationId: "funding-budget" }).then(
			(ref) => ({ ref }),
			(error: unknown) => ({ error }),
		);
		await flush();
		expect(fundingHook).toHaveBeenCalledOnce();
		f.clock.advance(10);
		await flush();
		funded.resolve({
			kind: "funded",
			ref: fixtureRef({ operationId: "funding", wallet: TEST_DESTINATION }),
		});
		await flush();
		expect(await sending).toHaveProperty("ref.operationId", "funding-budget");
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(2);
		const retry = vi.mocked(f.broadcaster.broadcast).mock.calls[1][0];
		expect(retry.control.deadlineMs).toBeGreaterThanOrEqual(15);
		expect(retry.control.signal.aborted).toBe(false);
		expect(retry.attempt.transaction.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("publishes frozen copies without freezing or retaining tracker-owned evidence", async () => {
		const f = lifecycleFixture();
		const events: IncludedEvent[] = [];
		f.cannon.on("included", (event) => {
			events.push(event);
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "owned-evidence" });
		const tracking = f.tracking(ref.operationId);
		const evidence = inclusion(ref.hashes[0]);
		await f.observe({
			kind: "included",
			operationId: ref.operationId,
			expectedRevision: tracking.revision,
			hash: ref.hashes[0],
			evidence,
		});
		await flush();
		expect(events).toHaveLength(1);
		expect(Object.isFrozen(evidence)).toBe(false);
		expect(Object.isFrozen(evidence.receipt)).toBe(false);
		expect(events[0].inclusion).not.toBe(evidence);
		expect(Object.isFrozen(events[0])).toBe(true);
		expect(Object.isFrozen(events[0].inclusion.receipt)).toBe(true);
		expect(Reflect.set(evidence, "observedAtMs", 99)).toBe(true);
		expect(events[0].inclusion.observedAtEpochMs).toBe(f.clock.epochMs());
		await f.cannon.close({ mode: "cancel" });
	});
});
