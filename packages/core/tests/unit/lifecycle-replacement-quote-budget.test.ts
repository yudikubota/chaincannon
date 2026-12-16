import { describe, expect, it, vi } from "vitest";
import { RpcRequestError } from "../../src/error-rpc.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("replacement quote budget", () => {
	it("stops fee-quote retries early and rebroadcasts when the quote read is exhausted", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
			broadcastRetry: {
				maxInvocations: 3,
				timeoutMs: 20_000,
				initialBackoffMs: 1,
				maxBackoffMs: 1,
			},
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "quote-outage" });
		await flush();
		const quote = vi.mocked(f.preparer.quote).getMockImplementation();
		vi.mocked(f.preparer.quote).mockImplementation(async (input) => {
			if (!input.replacement) return quote?.(input) as never;
			throw new RpcRequestError({
				kind: "transport",
				method: "eth_feeHistory",
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
				possibleExposure: false,
			});
		});
		const broadcasts = vi.mocked(f.broadcaster.broadcast).mock.calls.length;
		f.clock.advance(5);
		await flush();
		const replacementQuote = vi
			.mocked(f.preparer.quote)
			.mock.calls.map(([input]) => input)
			.find((input) => input.replacement);
		expect(replacementQuote).toBeDefined();
		const remainingMs = (replacementQuote?.control.deadlineMs ?? 0) - f.clock.now();
		expect(remainingMs).toBeLessThanOrEqual(15_000);
		expect(vi.mocked(f.broadcaster.broadcast).mock.calls.length).toBeGreaterThan(broadcasts);
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		await f.cannon.close({ mode: "cancel" });
	});
});
