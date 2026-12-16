import { describe, expect, it, vi } from "vitest";
import { SubmissionFailedError, SubmissionUnknownError } from "../../src/error-classes.js";
import { ObserverHub } from "../../src/lifecycle/observers.js";
import type { IncludedEvent } from "../../src/lifecycle-events.js";
import type { AttemptInvocation, BroadcastInput } from "../../src/rpc-types.js";
import { fixtureRef } from "../support/reliability-fixtures.js";
import { flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

function invocation(input: BroadcastInput, id: string): AttemptInvocation {
	return {
		hash: input.attempt.hash,
		invocationId: id,
		invokedAtMs: 0,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
	};
}
const rejection = {
	code: "gas-underpriced",
	cause: { name: "RpcError", message: "Underpriced" },
} as const;

describe("reviewed lifecycle exposure invariants", () => {
	it("rejects overlapping invocation callbacks before a second wire call", async () => {
		const f = lifecycleFixture();
		const wire: string[] = [];
		let overlappingError: unknown;
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const first = invocation(input, "first");
			await input.beforeInvoke(first);
			wire.push(first.invocationId);
			try {
				await input.beforeInvoke(invocation(input, "overlap"));
				wire.push("overlap");
			} catch (error) {
				overlappingError = error;
			}
			const evidence = { ...first, kind: "accepted", via: "hash" } as const;
			await input.onEvidence(evidence);
			return { outcome: "accepted", hash: input.attempt.hash, evidence: [evidence] };
		});
		await f.cannon.send(REQUEST, { operationId: "sequential-invocations" });
		await flush();
		expect(wire).toEqual(["first"]);
		expect(overlappingError).toBeInstanceOf(Error);
		expect(f.ledger.commit).toHaveBeenCalledOnce();
		await f.cannon.close({ mode: "cancel" });
	});

	it.each(["accepted", "unknown"] as const)(
		"retains delayed %s evidence from an old invocation after a newer rejection",
		async (kind) => {
			const f = lifecycleFixture();
			vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
				const first = invocation(input, "older");
				const second = invocation(input, "newer");
				const olderRejection = { ...first, kind: "rejected", rejection } as const;
				const newerRejection = { ...second, kind: "rejected", rejection } as const;
				await input.beforeInvoke(first);
				await input.onEvidence(olderRejection);
				await input.beforeInvoke(second);
				await input.onEvidence(newerRejection);
				const late =
					kind === "accepted"
						? ({ ...first, kind, via: "lookup" } as const)
						: ({
								...first,
								kind,
								cause: { name: "Timeout", message: "Uncertain old invocation" },
							} as const);
				await input.onEvidence(late);
				return { outcome: "definitively-rejected", rejection, evidence: [newerRejection] };
			});
			const outcome = await f.cannon
				.send(REQUEST, { operationId: `late-${kind}` })
				.catch((error: unknown) => error);
			await flush();
			expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
			expect(f.tracked.has(`late-${kind}`)).toBe(true);
			if (kind === "unknown") expect(outcome).toBeInstanceOf(SubmissionUnknownError);
			const closed = await f.cannon.close({ mode: "cancel" });
			expect(closed.unresolved).toHaveLength(1);
		},
	);

	it("invalidates gas-underpriced quotes before the next operation reuses the rejected nonce", async () => {
		const f = lifecycleFixture();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const wire = invocation(input, "stale-fee");
			await input.beforeInvoke(wire);
			const evidence = { ...wire, kind: "rejected", rejection } as const;
			await input.onEvidence(evidence);
			return { outcome: "definitively-rejected", evidence: [evidence], rejection };
		});
		await expect(f.cannon.send(REQUEST)).rejects.toBeInstanceOf(SubmissionFailedError);
		expect(f.preparer.invalidateFees).toHaveBeenCalledWith(1);
		expect(f.ledger.releaseUnbroadcast).toHaveBeenCalledOnce();
		const next = await f.cannon.send(REQUEST);
		expect(next.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});

	it("invalidates underpriced fees and bumps a known family without dropping it", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 3 },
		});
		vi.mocked(f.preparer.invalidateFees).mockImplementation(() => {});
		const dropped = vi.fn();
		f.cannon.on("dropped", dropped);
		const ref = await f.cannon.send(REQUEST, { operationId: "underpriced-family" });
		await flush();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const current = invocation(input, "underpriced-replacement");
			await input.beforeInvoke(current);
			const rejected = {
				...current,
				kind: "rejected",
				rejection: { ...rejection, code: "replacement-underpriced" },
			} as const;
			await input.onEvidence(rejected);
			return { outcome: "unknown", reason: "underpriced", evidence: [rejected] };
		});
		f.clock.advance(5);
		await flush();
		expect(f.preparer.invalidateFees).toHaveBeenCalledWith(1);
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		expect(dropped).not.toHaveBeenCalled();
		f.clock.advance(5);
		await flush();
		expect(f.preparer.prepareReplacement).toHaveBeenCalledTimes(2);
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(3);
		for (const [input] of vi.mocked(f.broadcaster.broadcast).mock.calls)
			expect(input.attempt.transaction.nonce).toBe(ref.nonce);
		expect(f.ledger.reserve).toHaveBeenCalledOnce();
		expect(f.ledger.releaseUnbroadcast).not.toHaveBeenCalled();
		await f.cannon.close({ mode: "cancel" });
	});

	it("passes a frozen owned copy to the protected observer callback", async () => {
		const hub = new ObserverHub();
		const ref = fixtureRef();
		const rawEvidence = inclusion(ref.hashes[0]);
		const { observedAtMs, ...rest } = rawEvidence;
		const evidence = { ...rest, observedAtEpochMs: observedAtMs };
		const event: IncludedEvent = {
			operationId: ref.operationId,
			revision: 1,
			ref,
			hash: ref.hashes[0],
			late: false,
			inclusion: evidence,
		};
		let received: IncludedEvent | undefined;
		hub.publish("included", event, (snapshot) => {
			received = snapshot;
		});
		await flush();
		expect(received).toEqual(event);
		expect(received).not.toBe(event);
		expect(received?.inclusion).not.toBe(evidence);
		expect(Object.isFrozen(received?.inclusion.receipt)).toBe(true);
		expect(Object.isFrozen(event)).toBe(false);
		expect(Object.isFrozen(evidence)).toBe(false);
	});
});
