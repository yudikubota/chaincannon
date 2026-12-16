import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError } from "../../src/error-classes.js";
import type { ReplacementEvent } from "../../src/lifecycle-events.js";
import { flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("ChainCannon attempt events", () => {
	it("emits one fee-bump event only after a replacement checkpoint succeeds", async () => {
		let failedCheckpoint = false;
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
			controlHooks: [
				{
					beforeBroadcast: async ({ record }) => {
						if (record.attempts.length === 1 || failedCheckpoint) return;
						failedCheckpoint = true;
						throw new InvalidTransactionError({ field: "checkpoint", reason: "invalid" });
					},
				},
			],
		});
		const events: ReplacementEvent[] = [];
		f.cannon.on("replaced", (event) => {
			events.push(event);
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "checkpoint-event" });
		await flush();
		f.clock.advance(5);
		await flush();
		expect(failedCheckpoint).toBe(true);
		expect(events).toEqual([]);
		f.clock.advance(5);
		await flush();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			operationId: ref.operationId,
			reason: "fee-bump",
			previousHash: ref.hashes[0],
		});
		expect(events[0].hash).not.toBe(ref.hashes[0]);
		f.clock.advance(5);
		await flush();
		expect(events).toHaveLength(1);
		await f.cannon.close({ mode: "cancel" });
	});

	it("marks the winning hash final and siblings replaced with frozen, redacted metadata", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
		});
		const events: ReplacementEvent[] = [];
		f.cannon.on("replaced", (event) => {
			events.push(event);
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "original-wins" });
		await flush();
		f.clock.advance(5);
		await flush();
		const replacement = vi.mocked(f.broadcaster.broadcast).mock.calls[1][0].attempt;
		const unresolved = f.cannon.getOperation(ref.operationId);
		expect(unresolved?.attempts).toHaveLength(2);
		for (const attempt of unresolved?.attempts ?? []) {
			expect(Object.isFrozen(attempt)).toBe(true);
			expect(Object.isFrozen(attempt.fees)).toBe(true);
			expect(Object.isFrozen(attempt.endpoint)).toBe(true);
			expect(attempt.endpoint).toEqual({
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			});
			expect(attempt).not.toHaveProperty("serialized");
		}
		await f.confirm(ref.operationId);
		await flush();
		const siblings = events.filter((event) => event.reason === "sibling-finalized");
		expect(siblings).toHaveLength(1);
		expect(siblings[0]).toMatchObject({
			operationId: ref.operationId,
			hash: ref.hashes[0],
			previousHash: replacement.hash,
		});
		const entry = f.cannon.getOperation(ref.operationId);
		expect(entry?.attempts).toEqual([]);
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(entry?.attempts)).toBe(true);
		expect(Object.isFrozen(entry?.wallet)).toBe(true);
		expect(Object.isFrozen(entry?.ref?.hashes)).toBe(true);
		await f.cannon.close();
	});

	it("applies positive inclusion returned by broadcast reconciliation without waiting for a tracker callback", async () => {
		const f = lifecycleFixture();
		const included = vi.fn();
		f.cannon.on("included", included);
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const accepted = await f.accepted(input);
			return {
				...accepted,
				outcome: "accepted",
				hash: input.attempt.hash,
				inclusion: inclusion(input.attempt.hash),
			};
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "reconciled-receipt" });
		await flush();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("included");
		expect(f.ledger.markIncluded).toHaveBeenCalledOnce();
		expect(included).toHaveBeenCalledOnce();
		expect(f.ledger.settle).not.toHaveBeenCalled();
		await f.confirm(ref.operationId);
		expect(f.ledger.markIncluded).toHaveBeenCalledOnce();
		expect(included).toHaveBeenCalledOnce();
		await f.cannon.close();
	});
});
