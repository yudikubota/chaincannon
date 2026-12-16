import { describe, expect, it, vi } from "vitest";
import { OperationCancelledError, SubmissionUnknownError } from "../../src/error-classes.js";
import type { SubmittedEvent } from "../../src/lifecycle-events.js";
import type { AttemptInvocation, BroadcastInput } from "../../src/rpc-types.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

function invocation(input: BroadcastInput, invocationId: string): AttemptInvocation {
	return {
		hash: input.attempt.hash,
		invocationId,
		invokedAtMs: 0,
		endpointId: "rpc",
		endpointLabel: "https://rpc.invalid",
	};
}

describe("lifecycle transport invocation counts", () => {
	it("counts retries of identical signed bytes while unresolved and drops history at finality", async () => {
		const f = lifecycleFixture();
		const submitted: SubmittedEvent[] = [];
		f.cannon.on("submitted", (event) => {
			submitted.push(event);
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const first = invocation(input, "first");
			await input.beforeInvoke(first);
			input.onInvoked?.(first);
			await input.onEvidence({
				...first,
				kind: "unknown",
				cause: { name: "Timeout", message: "timeout" },
			});
			const second = invocation(input, "second");
			await input.beforeInvoke(second);
			input.onInvoked?.(second);
			const evidence = { ...second, kind: "accepted", via: "hash" } as const;
			await input.onEvidence(evidence);
			return { outcome: "accepted", hash: second.hash, evidence: [evidence] };
		});
		const ref = await f.cannon.send(REQUEST);
		await flush();
		expect(submitted[0]?.broadcastInvocationCount).toBe(2);
		expect(f.cannon.getOperation(ref.operationId)).toMatchObject({ broadcastInvocationCount: 2 });
		expect(f.cannon.getOperation(ref.operationId)?.attempts).toHaveLength(1);
		await f.confirm(ref.operationId);
		expect(f.cannon.getOperation(ref.operationId)).toMatchObject({
			phase: "final",
			broadcastInvocationCount: 0,
			attempts: [],
		});
		await f.cannon.close();
	});

	it("retains zero when exposure commits but cancellation prevents the wire handoff", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			await input.beforeInvoke(invocation(input, "exposure-only"));
			throw new OperationCancelledError({ stage: "broadcast", reason: "caller" });
		});
		await expect(f.cannon.send(REQUEST, { operationId: "unwired" })).rejects.toBeInstanceOf(
			SubmissionUnknownError,
		);
		expect(f.cannon.getOperation("unwired")?.broadcastInvocationCount).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("does not overwrite a handoff count when an earlier evidence callback finishes its ledger await", async () => {
		const f = lifecycleFixture();
		const recorded = deferred<void>();
		vi.mocked(f.ledger.recordBroadcastResult).mockImplementationOnce(() => recorded.promise);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const call = invocation(input, "overlap");
			await input.beforeInvoke(call);
			const evidence = { ...call, kind: "accepted", via: "hash" } as const;
			const accepting = input.onEvidence(evidence);
			await flush();
			input.onInvoked?.(call);
			recorded.resolve();
			await accepting;
			return { outcome: "accepted", hash: call.hash, evidence: [evidence] };
		});
		const ref = await f.cannon.send(REQUEST);
		expect(f.cannon.getOperation(ref.operationId)?.broadcastInvocationCount).toBe(1);
		await f.cannon.close({ mode: "cancel" });
	});
});
