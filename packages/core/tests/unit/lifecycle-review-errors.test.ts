import { describe, expect, it, vi } from "vitest";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
	QuoteExpiredError,
	RevisionConflictError,
	RpcRequestError,
	SubmissionFailedError,
	SubmissionUnknownError,
	UnreconciledWalletError,
	WalletPausedError,
} from "../../src/error-classes.js";
import { classifyFailure } from "../../src/lifecycle/settle-failure.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";
import { expectWalletStillPaused } from "./lifecycle-paused.js";

const wallet = { chainId: 1, address: TEST_ADDRESS };
const causes = [
	new RpcRequestError({
		kind: "transport",
		method: "eth_estimateGas",
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
		possibleExposure: false,
	}),
	new WalletPausedError({ wallet, reason: "nonce-gap" }),
	new UnreconciledWalletError({ wallet, latestNonce: 0, pendingNonce: 1, timeoutMs: 10 }),
	new RevisionConflictError({ operationId: "failure", expectedRevision: 0, actualRevision: 1 }),
	new QuoteExpiredError({ operationId: "failure", expiresAtEpochMs: 1, observedAtEpochMs: 2 }),
	new DeadlineExceededError({ stage: "preparation", deadlineMs: 1 }),
	new OperationCancelledError({ stage: "preparation", reason: "caller" }),
	new InvalidTransactionError({ field: "to", reason: "invalid" }),
];

describe("lifecycle failure categories", () => {
	it("keeps failed unbroadcast cleanup owned without later broadcasting the failed operation", async () => {
		const f = lifecycleFixture({ replacement: { afterMs: 5, repairIntervalMs: 5 } });
		vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValue(
			new UnreconciledWalletError({ wallet, latestNonce: 0, pendingNonce: 1, timeoutMs: 10 }),
		);
		f.cannon.use((context) =>
			context.registerControlHooks({
				beforeBroadcast: async () => {
					throw new InvalidTransactionError({ field: "checkpoint", reason: "invalid" });
				},
			}),
		);
		await expect(f.cannon.send(REQUEST)).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "nonce",
		});
		f.clock.advance(10);
		await flush();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		await expectWalletStillPaused(f);
		const result = await f.cannon.close({ mode: "cancel" });
		expect(result.complete).toBe(false);
		expect(result.cleanupErrors.length).toBeGreaterThan(0);
	});
	it("never rebroadcasts a definitely rejected operation when nonce cleanup fails", async () => {
		const f = lifecycleFixture({ replacement: { afterMs: 5, repairIntervalMs: 5 } });
		vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValue(
			new UnreconciledWalletError({ wallet, latestNonce: 0, pendingNonce: 1, timeoutMs: 10 }),
		);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "rejected-before-cleanup",
				invokedAtMs: f.clock.now(),
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			};
			await input.beforeInvoke(invocation);
			const rejection = {
				code: "invalid-transaction",
				cause: { name: "RpcError", message: "Invalid transaction" },
			} as const;
			const evidence = { ...invocation, kind: "rejected", rejection } as const;
			await input.onEvidence(evidence);
			return { outcome: "definitively-rejected", rejection, evidence: [evidence] };
		});
		await expect(f.cannon.send(REQUEST)).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "nonce",
		});
		for (let tick = 0; tick < 3; tick++) {
			f.clock.advance(10);
			await flush();
		}
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		expect(f.preparer.prepareReplacement).not.toHaveBeenCalled();
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledTimes(5);
		const result = await f.cannon.close({ mode: "cancel" });
		expect(result.complete).toBe(false);
		expect(result.cleanupErrors.length).toBeGreaterThan(0);
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
	});
	it.each(causes)("preserves $name category on definite failure", async (cause) => {
		const f = lifecycleFixture();
		vi.mocked(f.preparer.quote).mockRejectedValueOnce(cause);
		const pending = f.cannon.send(REQUEST, { operationId: "failure" });
		await expect(pending).rejects.toMatchObject({
			name: "SubmissionFailedError",
			outcome: "not-submitted",
			category: cause.category,
			stage: "preparation",
		});
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		await f.cannon.close();
	});

	it("does not mislabel an unrecognized factory exception as validation", async () => {
		const f = lifecycleFixture();
		const pending = f.cannon.submitFactory({
			operationId: "unrecognized",
			runId: "review",
			factory: () => {
				throw { pluginSpecificFailure: true };
			},
		});
		await expect(pending).rejects.toMatchObject({
			name: "SubmissionFailedError",
			category: "unknown",
		});
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		await f.cannon.close();
	});

	it("uses explicit boundary fallbacks only for unrecognized causes", () => {
		expect(classifyFailure(undefined)).toBe("unknown");
		expect(classifyFailure(undefined, "signing")).toBe("signing");
		expect(classifyFailure(undefined, "checkpoint")).toBe("checkpoint");
		for (const cause of causes) expect(classifyFailure(cause, "signing")).toBe(cause.category);
	});

	it("keeps a typed RPC failure unknown after a wire invocation", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementation(async (input) => {
			await input.beforeInvoke({
				hash: input.attempt.hash,
				invocationId: "ambiguous-rpc",
				invokedAtMs: f.clock.now(),
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			});
			throw causes[0];
		});
		const pending = f.cannon.send(REQUEST, { operationId: "ambiguous" });
		await expect(pending).rejects.toBeInstanceOf(SubmissionUnknownError);
		await expect(pending).rejects.not.toBeInstanceOf(SubmissionFailedError);
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		expect(f.cannon.getOperation("ambiguous")?.phase).toBe("dropped");
		await f.cannon.close({ mode: "cancel" });
	});
});
