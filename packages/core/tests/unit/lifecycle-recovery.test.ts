import { describe, expect, it, vi } from "vitest";
import {
	InvalidTransactionError,
	SubmissionUnknownError,
	TrackedCapacityError,
} from "../../src/error-classes.js";
import type { FinalReceiptEvent } from "../../src/lifecycle-events.js";
import type { BroadcastInput, BroadcastResult } from "../../src/rpc-types.js";
import { createWalletSignerFake } from "../support/fake-pipeline.js";
import { TEST_ADDRESS, TEST_DESTINATION } from "../support/reliability-fixtures.js";
import { finality, flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

async function unknown(input: BroadcastInput): Promise<BroadcastResult> {
	const invocation = {
		hash: input.attempt.hash,
		invocationId: `unknown-${input.attempt.hash}`,
		invokedAtMs: 0,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
	};
	await input.beforeInvoke(invocation);
	const evidence = {
		...invocation,
		kind: "unknown",
		cause: { name: "Timeout", message: "Timed out" },
	} as const;
	await input.onEvidence(evidence);
	return { outcome: "unknown", reason: "budget", evidence: [evidence] };
}

describe("ChainCannon recovery", () => {
	it("repairs the earliest nonce when multiple operations quarantine the same wallet", async () => {
		const f = lifecycleFixture({
			maxInFlight: 2,
			trackingTimeoutMs: 5,
			replacement: { afterMs: 50, repairIntervalMs: 5 },
		});
		const first = await f.cannon.send(REQUEST, { operationId: "gap-first" });
		const second = await f.cannon.send(REQUEST, { operationId: "gap-second" });
		await flush();
		f.clock.advance(5);
		await flush();
		await f.expire(first.operationId);
		await f.expire(second.operationId);
		f.clock.advance(5);
		await flush();
		const calls = vi.mocked(f.broadcaster.broadcast).mock.calls;
		expect(calls.length).toBeGreaterThan(2);
		expect(calls[2][0].ref.operationId).toBe(first.operationId);
		expect(calls[2][0].attempt.transaction.nonce).toBe(first.nonce);
		await f.confirm(first.operationId);
		f.clock.advance(5);
		await flush();
		expect(
			calls.filter(([input]) => input.ref.operationId === second.operationId).length,
		).toBeGreaterThan(1);
		expect(f.ledger.reserve).toHaveBeenCalledTimes(2);
		await f.cannon.close({ mode: "cancel" });
	});

	it("retries a failed replacement checkpoint before ever exposing that stored attempt", async () => {
		const checkpoints: string[] = [];
		const exposed: string[] = [];
		let replacementFailed = false;
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
			controlHooks: [
				{
					beforeBroadcast: async ({ record }) => {
						const hash = record.attempts[record.attempts.length - 1].hash;
						checkpoints.push(hash);
						if (record.attempts.length > 1 && !replacementFailed) {
							replacementFailed = true;
							throw new InvalidTransactionError({ field: "checkpoint", reason: "invalid" });
						}
					},
				},
			],
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementation(async (input) => {
			exposed.push(input.attempt.hash);
			return f.accepted(input);
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "replacement-checkpoint" });
		await flush();
		f.clock.advance(5);
		await flush();
		expect(checkpoints).toHaveLength(2);
		expect(exposed).toEqual([ref.hashes[0]]);
		f.clock.advance(5);
		await flush();
		expect(checkpoints).toEqual([ref.hashes[0], checkpoints[1], checkpoints[1]]);
		expect(exposed).toEqual([ref.hashes[0], checkpoints[1]]);
		await f.cannon.close({ mode: "cancel" });
	});

	it("replaces at the same nonce, preserves the cumulative cap, and lets the original hash win", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "replace" });
		await flush();
		f.clock.advance(5);
		await flush();
		expect(f.preparer.prepareReplacement).toHaveBeenCalledOnce();
		const attempts = vi.mocked(f.broadcaster.broadcast).mock.calls.map(([input]) => input.attempt);
		expect(attempts).toHaveLength(2);
		expect(attempts[1].hash).not.toBe(attempts[0].hash);
		expect(attempts[1].transaction.nonce).toBe(ref.nonce);
		expect(attempts[1].transaction.data).toBe(attempts[0].transaction.data);
		await f.expire(ref.operationId);
		f.clock.advance(10);
		await flush();
		expect(f.preparer.prepareReplacement).toHaveBeenCalledOnce();
		await f.confirm(ref.operationId);
		const result = await f.cannon.waitForConfirmation(ref);
		expect(result.hash).toBe(ref.hashes[0]);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("returns unknown exposure without releasing or reserving a different nonce", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(unknown);
		const failure = await f.cannon
			.send(REQUEST, { operationId: "ambiguous" })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionUnknownError);
		expect(failure).toMatchObject({
			outcome: "unknown",
			ref: { operationId: "ambiguous", nonce: 0 },
		});
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		expect(f.tracked.has("ambiguous")).toBe(true);
		const result = await f.cannon.close({ mode: "cancel" });
		expect(result.complete).toBe(false);
		expect(result.unresolved).toHaveLength(1);
		expect(result.unresolved[0].ref.nonce).toBe(0);
	});

	it("keeps tracked capacity in quarantine while releasing active capacity", async () => {
		const f = lifecycleFixture({
			maxInFlight: 1,
			maxTrackedOperations: 1,
			wallets: [createWalletSignerFake(TEST_ADDRESS), createWalletSignerFake(TEST_DESTINATION)],
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "expired", wallet: TEST_ADDRESS });
		const waiting = f.cannon.waitForConfirmation(ref, { timeoutMs: 50 });
		await f.expire(ref.operationId);
		expect(f.ledger.quarantine).toHaveBeenCalledOnce();
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		await expect(
			f.cannon.send(REQUEST, { operationId: "at-capacity", wallet: TEST_DESTINATION }),
		).rejects.toMatchObject({ outcome: "not-submitted", cause: expect.any(TrackedCapacityError) });
		expect(f.preparer.quote).toHaveBeenCalledOnce();
		await f.confirm(ref.operationId);
		expect((await waiting).operationId).toBe(ref.operationId);
		expect(
			(await f.cannon.send(REQUEST, { operationId: "next", wallet: TEST_DESTINATION })).operationId,
		).toBe("next");
		await f.cannon.close({ mode: "cancel" });
	});

	it("repairs the same expired operation and emits a late final result", async () => {
		const f = lifecycleFixture({
			trackingTimeoutMs: 5,
			replacement: { repairIntervalMs: 5, afterMs: 50 },
		});
		const confirmed: FinalReceiptEvent[] = [];
		f.cannon.on("confirmed", (event) => {
			confirmed.push(event);
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "late" });
		await flush();
		f.clock.advance(5);
		await flush();
		await f.expire(ref.operationId);
		await flush();
		f.clock.advance(5);
		await flush();
		expect(vi.mocked(f.broadcaster.broadcast).mock.calls.length).toBeGreaterThan(1);
		for (const [input] of vi.mocked(f.broadcaster.broadcast).mock.calls) {
			expect(input.ref.operationId).toBe(ref.operationId);
			expect(input.attempt.transaction.nonce).toBe(ref.nonce);
			expect(input.attempt.transaction.data).toBe("0x");
		}
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		await f.confirm(ref.operationId);
		await flush();
		expect(confirmed).toHaveLength(1);
		expect(confirmed[0].late).toBe(true);
		expect((await f.cannon.send(REQUEST, { operationId: "unpaused" })).nonce).toBe(1);
		await f.cannon.close({ mode: "cancel" });
	});

	it("reopens inclusion on reorg and later finalizes only once", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "reorg" });
		const hash = ref.hashes[0];
		let current = f.tracking(ref.operationId);
		const previous = inclusion(hash);
		await f.observe({
			kind: "included",
			operationId: ref.operationId,
			expectedRevision: current.revision,
			hash,
			evidence: previous,
		});
		current = f.tracking(ref.operationId);
		await f.observe({
			kind: "reorg",
			operationId: ref.operationId,
			expectedRevision: current.revision,
			hash,
			previous,
		});
		expect(f.ledger.reopen).toHaveBeenCalledOnce();
		expect(f.ledger.settle).not.toHaveBeenCalled();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		await f.confirm(ref.operationId);
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("discards stale observations without finalizing the current revision", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "stale" });
		const current = f.tracking(ref.operationId);
		await f.observe({
			kind: "final",
			operationId: ref.operationId,
			expectedRevision: current.revision - 1,
			hash: ref.hashes[0],
			evidence: finality(ref.hashes[0]),
		});
		expect(f.ledger.settle).not.toHaveBeenCalled();
		await f.confirm(ref.operationId);
		expect(f.ledger.settle).toHaveBeenCalledOnce();
		await f.cannon.close();
	});

	it("looks up unknown references without acquiring a nonce or broadcasting", async () => {
		const f = lifecycleFixture();
		await f.cannon.init();
		const ref = {
			operationId: "external",
			chainId: 1,
			wallet: TEST_ADDRESS,
			nonce: 45,
			hashes: ["0xabc"] as const,
		};
		const wait = f.cannon.waitForConfirmation(ref);
		await flush();
		const current = [...f.tracked.values()].find((input) => input.ref.hashes[0] === "0xabc");
		expect(current).toBeDefined();
		if (!current) return;
		await f.confirm(current.ref.operationId);
		const event = await wait;
		expect(event.operationId).toBe("external");
		expect(event.revision).toBeNull();
		expect(event.latency).toBeNull();
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		await f.cannon.close();
	});
});
