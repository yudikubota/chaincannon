import { describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("accepted predecessor after rejected replacement", () => {
	it("does not quarantine an accepted operation after unsupported-method exhaustion", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
			broadcastRetry: {
				maxInvocations: 1,
				timeoutMs: 30_000,
				initialBackoffMs: 1,
				maxBackoffMs: 1,
			},
			components: { broadcaster: (options) => new DefaultBroadcastEngine(options) },
		});
		const dropped = vi.fn();
		f.cannon.on("dropped", dropped);
		f.rpc.enqueueSend({ kind: "accepted", via: "hash" });
		f.rpc.enqueueSend({
			kind: "rejected",
			rejection: {
				code: "unsupported-method",
				cause: { name: "RpcError", message: "Unsupported" },
			},
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "unsupported-family" });
		await flush();
		f.clock.advance(5);
		await flush();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		expect(dropped).not.toHaveBeenCalled();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				operationId: ref.operationId,
				reason: "predecessor-rejected",
			}),
		);
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps tracking all family hashes, reports the rejection, and never drops", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
		});
		const dropped = vi.fn();
		f.cannon.on("dropped", dropped);
		const ref = await f.cannon.send(REQUEST, { operationId: "accepted-family" });
		await flush();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "later-rejected",
				invokedAtMs: f.clock.now(),
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
			};
			await input.beforeInvoke(invocation);
			input.onInvoked?.(invocation);
			const evidence = {
				...invocation,
				kind: "rejected",
				rejection: {
					code: "replacement-underpriced",
					cause: { name: "RpcError", message: "Underpriced" },
				},
			} as const;
			await input.onEvidence(evidence);
			return { outcome: "unknown", reason: "predecessor-rejected", evidence: [evidence] };
		});
		f.clock.advance(5);
		await flush();
		const operation = f.cannon.getOperation(ref.operationId);
		expect(operation?.phase).toBe("broadcast");
		expect(operation?.ref?.hashes).toHaveLength(2);
		expect(f.tracked.get(ref.operationId)?.ref.hashes).toHaveLength(2);
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		expect(dropped).not.toHaveBeenCalled();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				operationId: ref.operationId,
				reason: "predecessor-rejected",
			}),
		);
		expect(f.preparer.invalidateFees).toHaveBeenCalledWith(1);
		await f.cannon.close({ mode: "cancel" });
	});

	it("keeps tracking an accepted operation when a rebroadcast hits an RPC outage", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 1 },
			broadcastRetry: {
				maxInvocations: 1,
				timeoutMs: 30_000,
				initialBackoffMs: 1,
				maxBackoffMs: 1,
			},
			components: { broadcaster: (options) => new DefaultBroadcastEngine(options) },
		});
		const dropped = vi.fn();
		const uncertain = vi.fn();
		f.cannon.on("dropped", dropped);
		f.cannon.on("uncertain", uncertain);
		f.rpc.enqueueSend({ kind: "accepted", via: "hash" });
		const ref = await f.cannon.send(REQUEST, { operationId: "outage-family" });
		await flush();
		vi.spyOn(f.rpc, "send").mockRejectedValue(
			new RpcRequestError({
				kind: "transport",
				method: "eth_sendRawTransaction",
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
				possibleExposure: false,
			}),
		);
		f.clock.advance(5);
		await flush();
		expect(f.rpc.send).toHaveBeenCalled();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		expect(f.ledger.quarantine).not.toHaveBeenCalled();
		expect(dropped).not.toHaveBeenCalled();
		expect(uncertain).not.toHaveBeenCalled();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({ operationId: ref.operationId, reason: "predecessor-accepted" }),
		);
		await f.cannon.close({ mode: "cancel" });
	});
});
