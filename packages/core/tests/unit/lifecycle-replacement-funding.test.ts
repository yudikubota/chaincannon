import { describe, expect, it, vi } from "vitest";
import type { FundingDecision } from "../../src/interfaces/lifecycle-hooks.js";
import type { BroadcastInput } from "../../src/rpc-types.js";
import { fixtureRef } from "../support/reliability-fixtures.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

async function replacementUnfunded(input: BroadcastInput) {
	const invocation = {
		hash: input.attempt.hash,
		invocationId: "replacement-unfunded",
		invokedAtMs: 0,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
	};
	await input.beforeInvoke(invocation);
	input.onInvoked?.(invocation);
	const evidence = {
		...invocation,
		kind: "rejected",
		rejection: {
			code: "insufficient-funds",
			cause: { name: "RpcError", message: "Insufficient funds" },
		},
	} as const;
	await input.onEvidence(evidence);
	return { outcome: "unknown", reason: "predecessor-rejected", evidence: [evidence] } as const;
}

describe("replacement insufficient funds after an earlier acceptance", () => {
	it("requests funding for the bumped attempt and rebroadcasts on the next pass", async () => {
		const onFundingRequired = vi.fn(
			async (): Promise<FundingDecision> => ({ kind: "funded", ref: fixtureRef() }),
		);
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
			controlHooks: [{ onFundingRequired }],
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "bumped-unfunded" });
		await flush();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(replacementUnfunded);
		f.clock.advance(5);
		await flush();
		expect(onFundingRequired).toHaveBeenCalledOnce();
		const record = f.cannon.getOperation(ref.operationId);
		expect(record?.phase).toBe("broadcast");
		const attempt = f.tracked.get(ref.operationId);
		expect(attempt?.ref.hashes).toHaveLength(2);
		const calls = vi.mocked(f.broadcaster.broadcast).mock.calls.length;
		f.clock.advance(5);
		await flush();
		expect(vi.mocked(f.broadcaster.broadcast).mock.calls.length).toBeGreaterThan(calls);
		await f.cannon.close({ mode: "cancel" });
	});

	it("does nothing extra when no funding hook is configured", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
		});
		const ref = await f.cannon.send(REQUEST, { operationId: "bumped-no-funder" });
		await flush();
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(replacementUnfunded);
		f.clock.advance(5);
		await flush();
		expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
		await f.cannon.close({ mode: "cancel" });
	});
});
