import { describe, expect, it, vi } from "vitest";
import { DuplicateOperationError, SubmissionFailedError } from "../../src/error-classes.js";
import type { FundingDecision } from "../../src/interfaces/lifecycle-hooks.js";
import type { BroadcastInput } from "../../src/rpc-types.js";
import { FakeContractError } from "../support/fake-errors.js";
import { fixtureRef, TEST_ADDRESS } from "../support/reliability-fixtures.js";
import {
	deferred,
	flush,
	type LifecycleFixture,
	lifecycleFixture,
	REQUEST,
} from "./lifecycle-fixture.js";
import { expectWalletStillPaused } from "./lifecycle-paused.js";

async function refused(input: BroadcastInput) {
	const invocation = {
		hash: input.attempt.hash,
		invocationId: "refused",
		invokedAtMs: 0,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
	};
	await input.beforeInvoke(invocation);
	input.onInvoked?.(invocation);
	const rejection = {
		code: "insufficient-funds",
		cause: { name: "RpcError", message: "Insufficient funds" },
	} as const;
	const evidence = { ...invocation, kind: "rejected", rejection } as const;
	await input.onEvidence(evidence);
	return { outcome: "definitively-rejected", rejection, evidence: [evidence] } as const;
}

describe("funding pause ownership", () => {
	it("resumes after a definite rejection when no funding hook exists", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(refused);
		await expect(f.cannon.send(REQUEST, { operationId: "no-funder" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		const ref = await f.cannon.send(REQUEST, { operationId: "safe-next", wallet: TEST_ADDRESS });
		expect(ref.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps an already queued N+1 behind N through funding and retry", async () => {
		const funding = deferred<FundingDecision>();
		const firstBroadcast = deferred<void>();
		const onFundingRequired = vi.fn(() => funding.promise);
		const f = lifecycleFixture({
			maxInFlight: 2,
			maxTrackedOperations: 2,
			controlHooks: [{ onFundingRequired }],
		});
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(async (input) => {
				const result = await refused(input);
				return firstBroadcast.promise.then(() => result);
			})
			.mockImplementation((input) => f.accepted(input));
		const first = f.cannon.send(REQUEST, { operationId: "nonce-n" });
		await flush();
		const second = f.cannon.send(REQUEST, { operationId: "nonce-n-plus-one" });
		await flush();
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(1);
		firstBroadcast.resolve();
		await flush();
		expect(onFundingRequired).toHaveBeenCalledOnce();
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(1);
		funding.resolve({ kind: "funded", ref: fixtureRef() });
		const firstRef = await first;
		const secondRef = await second;
		expect(firstRef.nonce).toBe(0);
		expect(secondRef.nonce).toBe(1);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(3);
		await f.cannon.close({ mode: "cancel" });
	});

	it("holds an aborted pending funding decision until its late result", async () => {
		const funding = deferred<FundingDecision>();
		const aborter = new AbortController();
		const f = lifecycleFixture({ controlHooks: [{ onFundingRequired: () => funding.promise }] });
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(refused);
		const first = f.cannon.send(REQUEST, {
			operationId: "aborted-funding",
			signal: aborter.signal,
		});
		await flush();
		aborter.abort();
		await expect(first).rejects.toBeInstanceOf(SubmissionFailedError);
		await expectWalletStillPaused(f, { operationId: "blocked" });
		funding.resolve({ kind: "funded", ref: fixtureRef() });
		await flush();
		const retried = await f.cannon.send(REQUEST, { operationId: "after-funded" });
		expect(retried.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("transfers a late unknown funding outcome to the finality watcher", async () => {
		const funding = deferred<FundingDecision>();
		const aborter = new AbortController();
		const f = lifecycleFixture({ controlHooks: [{ onFundingRequired: () => funding.promise }] });
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(refused);
		const first = f.cannon.send(REQUEST, {
			operationId: "unknown-funding",
			signal: aborter.signal,
		});
		await flush();
		aborter.abort();
		await expect(first).rejects.toBeInstanceOf(SubmissionFailedError);
		funding.resolve({ kind: "unknown", ref: fixtureRef({ operationId: "treasury-pending" }) });
		await flush();
		await expectWalletStillPaused(f, { operationId: "still-blocked" });
		await f.cannon.close({ mode: "cancel" });
	});

	it("rejects a same-ID retry while the earlier attempt still owns its funding pause", async () => {
		const funding = deferred<FundingDecision>();
		const aborter = new AbortController();
		const f = lifecycleFixture({ controlHooks: [{ onFundingRequired: () => funding.promise }] });
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(refused);
		const first = f.cannon.send(REQUEST, { operationId: "business-key", signal: aborter.signal });
		await flush();
		aborter.abort();
		await expect(first).rejects.toBeInstanceOf(SubmissionFailedError);
		await expect(
			f.cannon.send(REQUEST, { operationId: "business-key", wallet: TEST_ADDRESS }),
		).rejects.toBeInstanceOf(DuplicateOperationError);
		funding.resolve({ kind: "funded", ref: fixtureRef() });
		await flush();
		const retried = await f.cannon.send(REQUEST, { operationId: "business-key" });
		expect(retried.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("queues new sends on a one-wallet pod while funding runs, then admits them", async () => {
		const funding = deferred<FundingDecision>();
		const f = lifecycleFixture({ controlHooks: [{ onFundingRequired: () => funding.promise }] });
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(refused)
			.mockImplementation((input) => f.accepted(input));
		const first = f.cannon.send(REQUEST, { operationId: "needs-funds" });
		await flush();
		const waiting = ["a", "b", "c"].map((id) => f.cannon.send(REQUEST, { operationId: id }));
		let settled = 0;
		for (const send of waiting)
			void send.then(
				() => settled++,
				() => settled++,
			);
		await flush();
		expect(settled).toBe(0);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(1);
		funding.resolve({ kind: "funded", ref: fixtureRef() });
		expect((await first).nonce).toBe(0);
		const refs = await Promise.all(waiting);
		expect(refs.map((ref) => ref.nonce).sort()).toEqual([1, 2, 3]);
		await f.cannon.close({ mode: "cancel" });
	});

	it("fails a queued send at its admission timeout when funding never settles", async () => {
		const funding = deferred<FundingDecision>();
		const f = lifecycleFixture({ controlHooks: [{ onFundingRequired: () => funding.promise }] });
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(refused);
		void f.cannon.send(REQUEST, { operationId: "stuck-funding" }).catch(() => {});
		await flush();
		const queued = f.cannon.send(REQUEST, { operationId: "times-out", admissionTimeoutMs: 50 });
		const failure = expect(queued).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "deadline",
		});
		await flush();
		f.clock.advance(50);
		await failure;
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(1);
		await f.cannon.close({ mode: "cancel" });
	});

	async function unknownFunding(
		trackingTimeoutMs = 1_000,
		beforeFunding?: (f: LifecycleFixture) => void,
	) {
		const funding = deferred<FundingDecision>();
		const aborter = new AbortController();
		const f = lifecycleFixture({
			trackingTimeoutMs,
			maxTrackedOperations: beforeFunding ? 1 : undefined,
			controlHooks: [{ onFundingRequired: () => funding.promise }],
		});
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(refused)
			.mockImplementation((input) => f.accepted(input));
		const first = f.cannon.send(REQUEST, { operationId: "underfunded", signal: aborter.signal });
		await flush();
		aborter.abort();
		await expect(first).rejects.toBeInstanceOf(SubmissionFailedError);
		beforeFunding?.(f);
		funding.resolve({ kind: "unknown", ref: fixtureRef({ operationId: "external-treasury" }) });
		await flush();
		const lookup = [...f.tracked.keys()].find((id) => id.startsWith("lookup:"));
		if (!lookup) throw new FakeContractError("no receipt lookup is tracked");
		return { f, lookup };
	}

	it("lifts the pause when an unknown external funding ref is found by receipt lookup", async () => {
		const { f, lookup } = await unknownFunding();
		await f.confirm(lookup);
		await flush();
		const ref = await f.cannon.send(REQUEST, { operationId: "after-lookup", wallet: TEST_ADDRESS });
		expect(ref.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("lifts the pause with a diagnostic when the funding lookup expires", async () => {
		const { f } = await unknownFunding(1_000);
		f.clock.advance(1_000);
		await flush();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				component: "funding",
				operationId: "external-treasury",
				reason: "funding-unknown-expired",
			}),
		);
		const ref = await f.cannon.send(REQUEST, { operationId: "after-expiry", wallet: TEST_ADDRESS });
		expect(ref.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("reports a lookup error as a watch failure with only the error name and code", async () => {
		const { f } = await unknownFunding(1_000, (fixture) => {
			void fixture.cannon
				.waitForConfirmation(fixtureRef({ operationId: "slot-holder" }))
				.catch(() => {});
		});
		await flush();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				component: "funding",
				operationId: "external-treasury",
				reason: "funding-watch-failed",
				cause: {
					name: "TrackedCapacityError",
					code: "TRACKED_CAPACITY",
					message: "Funding watch lookup failed",
				},
			}),
		);
		const ref = await f.cannon.send(REQUEST, {
			operationId: "after-failure",
			wallet: TEST_ADDRESS,
		});
		expect(ref.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});
});
