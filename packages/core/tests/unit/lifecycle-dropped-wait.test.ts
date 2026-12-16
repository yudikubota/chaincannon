import { describe, expect, it } from "vitest";
import { TransactionRevertedError } from "../../src/error-classes.js";
import { finality, flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("retained dropped confirmation waits", () => {
	it("keeps waiting for a late final result after quarantine", async () => {
		const f = lifecycleFixture({ trackingTimeoutMs: 5 });
		const ref = await f.cannon.send(REQUEST, { operationId: "late-wait" });
		const waiting = f.cannon.waitForConfirmation(ref, { timeoutMs: 50 });
		let settled = false;
		void waiting.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await f.expire(ref.operationId);
		await flush();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("dropped");
		expect(settled).toBe(false);
		const startedAfterDrop = f.cannon.waitForConfirmation(ref, { timeoutMs: 50 });
		await f.confirm(ref.operationId);
		expect((await waiting).hash).toBe(ref.hashes[0]);
		expect((await startedAfterDrop).hash).toBe(ref.hashes[0]);
		await f.cannon.close();
	});

	it("rejects a retained dropped wait if a late receipt reverts", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.send(REQUEST, { operationId: "late-revert" });
		await f.expire(ref.operationId);
		const waiting = f.cannon.waitForConfirmation(ref);
		const hash = ref.hashes[0];
		let tracked = f.tracking(ref.operationId);
		await f.observe({
			kind: "included",
			operationId: ref.operationId,
			expectedRevision: tracked.revision,
			hash,
			evidence: inclusion(hash),
		});
		tracked = f.tracking(ref.operationId);
		const evidence = finality(hash);
		await f.observe({
			kind: "final",
			operationId: ref.operationId,
			expectedRevision: tracked.revision,
			hash,
			evidence: { ...evidence, receipt: { ...evidence.receipt, status: 0 } },
		});
		await expect(waiting).rejects.toBeInstanceOf(TransactionRevertedError);
		await f.cannon.close();
	});

	it("ends at its own fake-clock deadline while the operation remains dropped", async () => {
		const f = lifecycleFixture({ trackingTimeoutMs: 5 });
		const ref = await f.cannon.send(REQUEST, { operationId: "bounded-wait" });
		const waiting = f.cannon.waitForConfirmation(ref, { timeoutMs: 20 });
		const rejected = expect(waiting).rejects.toMatchObject({
			name: "SubmissionUnknownError",
			reason: "wait-timeout",
			ref: { operationId: ref.operationId },
		});
		await f.expire(ref.operationId);
		f.clock.advance(19);
		await flush();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("dropped");
		f.clock.advance(1);
		await rejected;
		await f.cannon.close({ mode: "cancel" });
	});
});
