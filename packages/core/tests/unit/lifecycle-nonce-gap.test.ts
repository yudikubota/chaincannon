import { describe, expect, it, vi } from "vitest";
import { SubmissionFailedError } from "../../src/error-classes.js";
import type { BroadcastInput, RpcReadResult } from "../../src/rpc-types.js";
import { fixtureWalletSnapshot } from "../support/reliability-fixtures.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

async function highNonceRefusal(input: BroadcastInput) {
	const invocation = {
		hash: input.attempt.hash,
		invocationId: "nonce-too-high",
		invokedAtMs: 0,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
	};
	await input.beforeInvoke(invocation);
	input.onInvoked?.(invocation);
	const rejection = {
		code: "nonce-too-high",
		cause: { name: "RpcError", message: "Nonce too high" },
	} as const;
	const evidence = { ...invocation, kind: "rejected", rejection } as const;
	await input.onEvidence(evidence);
	return { outcome: "definitively-rejected", rejection, evidence: [evidence] } as const;
}

describe("nonce-too-high gap response", () => {
	it("returns the definite refusal promptly and cancels hanging background nonce reads on close", async () => {
		const f = lifecycleFixture();
		const pending = deferred<RpcReadResult<"eth_getTransactionCount">>();
		f.rpc.enqueueReadStep("eth_getTransactionCount", () => pending.promise);
		f.rpc.enqueueReadStep("eth_getTransactionCount", () => pending.promise);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(highNonceRefusal);
		await expect(f.cannon.send(REQUEST, { operationId: "high-nonce" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		await f.cannon.close({ mode: "cancel" });
	});

	it("fails the refused nonce, releases it, and expedites an earlier retained nonce", async () => {
		const f = lifecycleFixture({ maxInFlight: 2, maxTrackedOperations: 2 });
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce((input) => f.accepted(input))
			.mockImplementationOnce(highNonceRefusal)
			.mockImplementation((input) => f.accepted(input));
		const earlier = await f.cannon.send(REQUEST, { operationId: "earlier" });
		for (const value of [0, 0])
			f.rpc.enqueueRead("eth_getTransactionCount", {
				value,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
				observedAtMs: 0,
			});
		vi.mocked(f.ledger.reconcile).mockResolvedValue({
			snapshot: fixtureWalletSnapshot(),
			actions: [],
		});
		await expect(f.cannon.send(REQUEST, { operationId: "refused" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledWith(
			expect.objectContaining({
				reason: "definitively-rejected",
				reservation: expect.objectContaining({ nonce: 1 }),
			}),
		);
		expect(f.ledger.reconcile).toHaveBeenCalledWith(
			expect.objectContaining({ observedRevision: 0 }),
		);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(3);
		expect(earlier.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("holds queued sends on the wallet until gap reconciliation finishes", async () => {
		const f = lifecycleFixture({ maxInFlight: 2, maxTrackedOperations: 2 });
		const refuse = deferred<void>();
		const counts = deferred<RpcReadResult<"eth_getTransactionCount">>();
		f.rpc.enqueueReadStep("eth_getTransactionCount", () => counts.promise);
		f.rpc.enqueueReadStep("eth_getTransactionCount", () => counts.promise);
		vi.mocked(f.ledger.reconcile).mockResolvedValue({
			snapshot: fixtureWalletSnapshot(),
			actions: [],
		});
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(async (input) => {
				await refuse.promise;
				return highNonceRefusal(input);
			})
			.mockImplementation((input) => f.accepted(input));
		const refused = f.cannon.send(REQUEST, { operationId: "refused" });
		const refusedResult = expect(refused).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		const queued = f.cannon.send(REQUEST, { operationId: "queued" });
		await flush();
		refuse.resolve();
		await refusedResult;
		await flush();
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(1);
		counts.resolve({
			value: 0,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake.invalid",
			observedAtMs: 0,
		});
		const ref = await queued;
		expect(ref.nonce).toBe(0);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(2);
		await f.cannon.close({ mode: "cancel" });
	});
});
