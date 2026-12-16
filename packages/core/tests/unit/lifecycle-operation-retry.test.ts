import { describe, expect, it, vi } from "vitest";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import {
	DuplicateOperationError,
	InvalidTransactionError,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "../../src/error-classes.js";
import type { BroadcastInput } from "../../src/rpc-types.js";
import { FakeContractError } from "../support/fake-errors.js";
import { fixtureAttempt } from "../support/reliability-fixtures.js";
import {
	deferred,
	finality,
	flush,
	inclusion,
	lifecycleFixture,
	REQUEST,
} from "./lifecycle-fixture.js";

async function reject(input: BroadcastInput) {
	const invocation = {
		hash: input.attempt.hash,
		invocationId: "refused",
		invokedAtMs: 0,
		endpointId: "rpc",
		endpointLabel: "rpc",
	};
	await input.beforeInvoke(invocation);
	input.onInvoked?.(invocation);
	const rejection = {
		code: "invalid-transaction",
		cause: { name: "RpcError", message: "Refused" },
	} as const;
	const evidence = { ...invocation, kind: "rejected", rejection } as const;
	await input.onEvidence(evidence);
	return { outcome: "definitively-rejected", evidence: [evidence], rejection } as const;
}

describe("retrying a definitely-not-submitted operation ID", () => {
	it("reuses the ID and nonce after a checkpoint failure", async () => {
		const checkpoint = vi
			.fn(async () => {})
			.mockRejectedValueOnce(
				new InvalidTransactionError({ field: "checkpoint", reason: "invalid" }),
			);
		const f = lifecycleFixture({ controlHooks: [{ beforeBroadcast: checkpoint }] });
		await expect(f.cannon.send(REQUEST, { operationId: "retry" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		expect(f.cannon.getOperation("retry")?.phase).toBe("failed-before-broadcast");
		const ref = await f.cannon.send(REQUEST, { operationId: "retry" });
		expect(ref.nonce).toBe(0);
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		await f.confirm(ref.operationId);
		await expect(f.cannon.send(REQUEST, { operationId: "retry" })).rejects.toBeInstanceOf(
			DuplicateOperationError,
		);
		await f.cannon.close();
	});

	it("admits only one simultaneous retry of a failed operation", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.preparer.quote).mockRejectedValueOnce(
			new InvalidTransactionError({ field: "estimate", reason: "invalid" }),
		);
		await expect(f.cannon.send(REQUEST, { operationId: "retry-race" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		const first = f.cannon.send(REQUEST, { operationId: "retry-race" });
		const second = f.cannon.send(REQUEST, { operationId: "retry-race" });
		await expect(second).rejects.toBeInstanceOf(DuplicateOperationError);
		expect((await first).nonce).toBe(0);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		await f.cannon.close({ mode: "cancel" });
	});

	it("preserves a failed record when capacity prevents its retry", async () => {
		const f = lifecycleFixture({ maxTrackedOperations: 1 });
		vi.mocked(f.preparer.quote).mockRejectedValueOnce(
			new InvalidTransactionError({ field: "estimate", reason: "invalid" }),
		);
		await expect(f.cannon.send(REQUEST, { operationId: "capacity-retry" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		const holder = await f.cannon.send(REQUEST);
		await expect(f.cannon.send(REQUEST, { operationId: "capacity-retry" })).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "capacity",
		});
		expect(f.cannon.getOperation("capacity-retry")?.phase).toBe("failed-before-broadcast");
		await f.confirm(holder.operationId);
		expect((await f.cannon.send(REQUEST, { operationId: "capacity-retry" })).nonce).toBe(1);
		await f.cannon.close({ mode: "cancel" });
	});

	it("replaces a definitive rejection and removes every old hash alias", async () => {
		let store!: InMemoryTransactionStore;
		const f = lifecycleFixture({
			components: {
				transactionStore: (options) => {
					store = new InMemoryTransactionStore(options);
					return store;
				},
			},
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(reject);
		await expect(f.cannon.send(REQUEST, { operationId: "rejected" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		const old = f.cannon.getOperation("rejected")!;
		const hash = old.ref!.hashes[0];
		expect(store.findByHash({ chainId: 1, hash })).toBeUndefined();
		const ref = await f.cannon.send(REQUEST, { operationId: "rejected" });
		expect(ref.nonce).toBe(0);
		expect(ref.hashes).not.toContain(hash);
		expect(store.findByHash({ chainId: 1, hash })).toBeUndefined();
		expect(store.stats()).toMatchObject({ unresolved: 1, terminal: 0, hashAliases: 1 });
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps the ID reserved until failed nonce cleanup completes", async () => {
		const f = lifecycleFixture({ replacement: { repairIntervalMs: 5 } });
		const checkpoint = new InvalidTransactionError({ field: "checkpoint", reason: "invalid" });
		f.cannon.use((context) =>
			context.registerControlHooks({
				beforeBroadcast: vi.fn(async () => {}).mockRejectedValueOnce(checkpoint),
			}),
		);
		vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValueOnce(checkpoint);
		await expect(f.cannon.send(REQUEST, { operationId: "cleanup" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		await expect(f.cannon.send(REQUEST, { operationId: "cleanup" })).rejects.toBeInstanceOf(
			DuplicateOperationError,
		);
		await flush();
		f.clock.advance(5);
		await flush();
		expect((await f.cannon.send(REQUEST, { operationId: "cleanup" })).nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps an unknown exposed operation protected from a same-ID retry", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "uncertain",
				invokedAtMs: f.clock.now(),
				endpointId: "rpc",
				endpointLabel: "rpc",
			};
			await input.beforeInvoke(invocation);
			input.onInvoked?.(invocation);
			const evidence = {
				...invocation,
				kind: "unknown",
				cause: { name: "Timeout", message: "Timed out" },
			} as const;
			await input.onEvidence(evidence);
			return { outcome: "unknown", reason: "budget", evidence: [evidence] };
		});
		await expect(f.cannon.send(REQUEST, { operationId: "unknown" })).rejects.toBeInstanceOf(
			SubmissionUnknownError,
		);
		await expect(f.cannon.send(REQUEST, { operationId: "unknown" })).rejects.toBeInstanceOf(
			DuplicateOperationError,
		);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps a mined revert protected because its nonce was consumed", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "reverted" });
		const hash = ref.hashes[0];
		const included = inclusion(hash);
		await f.observe({
			kind: "included",
			operationId: ref.operationId,
			expectedRevision: f.tracking(ref.operationId).revision,
			hash,
			evidence: { ...included, receipt: { ...included.receipt, status: 0 } },
		});
		const final = finality(hash);
		await f.observe({
			kind: "final",
			operationId: ref.operationId,
			expectedRevision: f.tracking(ref.operationId).revision,
			hash,
			evidence: { ...final, receipt: { ...final.receipt, status: 0 } },
		});
		await expect(f.cannon.send(REQUEST, { operationId: "reverted" })).rejects.toBeInstanceOf(
			DuplicateOperationError,
		);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.broadcaster.broadcast).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("protects the new attempt from stale callbacks of the rejected attempt", async () => {
		const f = lifecycleFixture();
		let previous: BroadcastInput | undefined;
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			previous = input;
			return reject(input);
		});
		await expect(f.cannon.send(REQUEST, { operationId: "generation" })).rejects.toBeInstanceOf(
			SubmissionFailedError,
		);
		const quote = deferred<Awaited<ReturnType<typeof f.preparer.quote>>>();
		vi.mocked(f.preparer.quote).mockImplementationOnce(() => quote.promise);
		const next = f.cannon.send(REQUEST, { operationId: "generation" });
		await flush();
		if (!previous) return expect.fail("Expected first broadcast");
		await expect(
			previous.beforeInvoke({
				hash: previous.attempt.hash,
				invocationId: "stale",
				invokedAtMs: 0,
				endpointId: "rpc",
				endpointLabel: "rpc",
			}),
		).rejects.toThrow();
		expect(f.cannon.getOperation("generation")?.phase).toBe("preparing");
		const rejected = expect(next).rejects.toBeInstanceOf(SubmissionFailedError);
		await f.cannon.close({ mode: "cancel" });
		await rejected;
	});

	async function failedThenReused(f: ReturnType<typeof lifecycleFixture>) {
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(reject)
			.mockImplementation((input) => f.accepted(input));
		const failure = await f.cannon
			.send(REQUEST, { operationId: "reused" })
			.catch((error: unknown) => error);
		if (!(failure instanceof SubmissionFailedError) || !failure.ref)
			throw new FakeContractError("expected a signed definite failure");
		await flush();
		const current = await f.cannon.send(REQUEST, { operationId: "reused" });
		return { oldRef: failure.ref, current };
	}

	it("reports superseded for a ref whose hashes the reused ID's record does not hold", async () => {
		const f = lifecycleFixture();
		const { oldRef, current } = await failedThenReused(f);
		expect(current.hashes).not.toEqual(oldRef.hashes);
		await expect(f.cannon.waitForConfirmation(oldRef)).rejects.toMatchObject({
			details: { field: "ref", reason: "superseded" },
		});
		await f.cannon.close({ mode: "cancel" });
	});

	it("never reports not-submitted when a reused ID re-signs identical bytes", async () => {
		const f = lifecycleFixture({ retentionTtlMs: 10 });
		const hash = `0x${"ab".repeat(32)}` as const;
		vi.mocked(f.preparer.prepare).mockImplementation(async ({ quoted, reservation }) =>
			fixtureAttempt({
				hash,
				serialized: hash,
				transaction: { ...quoted.intent, nonce: reservation.nonce },
			}),
		);
		const { oldRef, current } = await failedThenReused(f);
		expect(current.hashes).toEqual(oldRef.hashes);
		await f.confirm(current.operationId);
		expect((await f.cannon.waitForConfirmation(oldRef)).hash).toBe(hash);
		f.clock.advance(10);
		expect(f.cannon.getOperation("reused")).toBeUndefined();
		const afterEviction = f.cannon.waitForConfirmation(oldRef);
		await flush();
		const lookup = [...f.tracked.keys()].find((id) => id.startsWith("lookup:"));
		if (!lookup) throw new FakeContractError("evicted ref is not looked up on chain");
		await f.confirm(lookup);
		expect((await afterEviction).hash).toBe(hash);
		await f.cannon.close({ mode: "cancel" });
	});
});
