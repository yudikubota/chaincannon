import { describe, expect, it, vi } from "vitest";
import {
	InvalidTransactionError,
	SubmissionFailedError,
	UnreconciledWalletError,
} from "../../src/error-classes.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";
import { expectWalletStillPaused } from "./lifecycle-paused.js";

function failedCleanupFixture() {
	const checkpoint = vi
		.fn(async () => {})
		.mockRejectedValueOnce(new InvalidTransactionError({ field: "checkpoint", reason: "invalid" }));
	const f = lifecycleFixture({
		replacement: { afterMs: 50, repairIntervalMs: 5 },
		controlHooks: [{ beforeBroadcast: checkpoint }],
	});
	vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValueOnce(
		new UnreconciledWalletError({
			wallet: { chainId: 1, address: TEST_ADDRESS },
			latestNonce: 0,
			pendingNonce: 1,
			timeoutMs: 10,
		}),
	);
	return f;
}

describe("cleanup-only nonce recovery", () => {
	it("ignores tracking expiry during definite-rejection cleanup and then safely reuses the nonce", async () => {
		const f = lifecycleFixture({
			trackingTimeoutMs: 5,
			replacement: { afterMs: 50, repairIntervalMs: 20 },
		});
		const failure = new UnreconciledWalletError({
			wallet: { chainId: 1, address: TEST_ADDRESS },
			latestNonce: 0,
			pendingNonce: 1,
			timeoutMs: 10,
		});
		vi.mocked(f.ledger.releaseUnbroadcast)
			.mockRejectedValueOnce(failure)
			.mockRejectedValueOnce(failure);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "rejected-before-expiry",
				invokedAtMs: 0,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			};
			await input.beforeInvoke(invocation);
			const rejection = {
				code: "invalid-transaction",
				cause: { name: "RpcError", message: "Rejected" },
			} as const;
			const evidence = { ...invocation, kind: "rejected", rejection } as const;
			await input.onEvidence(evidence);
			return { outcome: "definitively-rejected", evidence: [evidence], rejection };
		});
		await expect(
			f.cannon.send(REQUEST, { operationId: "cleanup-after-expiry" }),
		).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		f.clock.advance(6);
		await flush();
		await f.expire("cleanup-after-expiry");
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		expect(f.cannon.getOperation("cleanup-after-expiry")?.phase).toBe("broadcast");
		f.clock.advance(14);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(3);
		expect(f.cannon.getOperation("cleanup-after-expiry")?.phase).toBe("rejected");
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		expect(f.preparer.prepareReplacement).not.toHaveBeenCalled();
		const next = await f.cannon.send(REQUEST, { wallet: TEST_ADDRESS });
		expect(next.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("retries cleanup, terminalizes the original failure, and unpauses nonce reuse without broadcasting it", async () => {
		const f = failedCleanupFixture();
		const sending = f.cannon.send(REQUEST, { operationId: "cleanup-retry" });
		const failure = await sending.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionFailedError);
		await expectWalletStillPaused(f);
		await flush();
		f.clock.advance(5);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		expect(f.cannon.getOperation("cleanup-retry")?.phase).toBe("failed-before-broadcast");
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		await expect(sending).rejects.toBe(failure);
		const next = await f.cannon.send(REQUEST, {
			operationId: "after-cleanup",
			wallet: TEST_ADDRESS,
		});
		expect(next.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("retries cleanup of definitive rejection without retrying its signed transaction", async () => {
		const f = lifecycleFixture({ replacement: { afterMs: 50, repairIntervalMs: 5 } });
		const releaseFailure = new UnreconciledWalletError({
			wallet: { chainId: 1, address: TEST_ADDRESS },
			latestNonce: 0,
			pendingNonce: 1,
			timeoutMs: 10,
		});
		vi.mocked(f.ledger.releaseUnbroadcast)
			.mockRejectedValueOnce(releaseFailure)
			.mockRejectedValueOnce(releaseFailure);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "definitive",
				invokedAtMs: 0,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			};
			await input.beforeInvoke(invocation);
			const rejection = {
				code: "invalid-transaction",
				cause: { name: "RpcError", message: "Rejected" },
			} as const;
			const evidence = { ...invocation, kind: "rejected", rejection } as const;
			await input.onEvidence(evidence);
			return { outcome: "definitively-rejected", evidence: [evidence], rejection };
		});
		await expect(
			f.cannon.send(REQUEST, { operationId: "rejected-cleanup" }),
		).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		f.clock.advance(5);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(3);
		expect(f.cannon.getOperation("rejected-cleanup")?.phase).toBe("rejected");
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		expect(f.preparer.prepareReplacement).not.toHaveBeenCalled();
		expect((await f.cannon.close()).complete).toBe(true);
	});

	it("joins a pending cleanup retry during close without issuing a concurrent release", async () => {
		const f = failedCleanupFixture();
		const retry = deferred<void>();
		vi.mocked(f.ledger.releaseUnbroadcast).mockImplementationOnce(() => retry.promise);
		await expect(f.cannon.send(REQUEST, { operationId: "joined-cleanup" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		await flush();
		f.clock.advance(5);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		let closed = false;
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 }).then((result) => {
			closed = true;
			return result;
		});
		await flush();
		expect(closed).toBe(false);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		retry.resolve();
		expect((await closing).complete).toBe(true);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
	});

	it("does not terminalize or broadcast after a retry completes beyond the close deadline", async () => {
		const f = failedCleanupFixture();
		const retry = deferred<void>();
		vi.mocked(f.ledger.releaseUnbroadcast).mockImplementationOnce(() => retry.promise);
		await expect(f.cannon.send(REQUEST, { operationId: "late-cleanup" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		await flush();
		f.clock.advance(5);
		await flush();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
		const closing = f.cannon.close({ mode: "cancel", timeoutMs: 10 });
		await flush();
		f.clock.advance(10);
		await flush();
		expect((await closing).complete).toBe(false);
		const before = f.cannon.getOperation("late-cleanup");
		retry.resolve();
		await flush();
		expect(f.cannon.getOperation("late-cleanup")).toEqual(before);
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(2);
	});
});
