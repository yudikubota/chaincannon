import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError, SubmissionFailedError } from "../../src/error-classes.js";
import { AdvancedChainCannon as ChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { autoFund } from "../../src/plugins/auto-fund.js";
import { createWalletSignerFake } from "../support/fake-pipeline.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";
import { expectWalletStillPaused } from "./lifecycle-paused.js";

describe("ChainCannon resource and funding safety", () => {
	it("closes an already-created RPC when a later component factory throws", async () => {
		const f = lifecycleFixture();
		const close = vi.spyOn(f.rpc, "close");
		const error = new InvalidTransactionError({ field: "preparer.factory", reason: "invalid" });
		const cannon = new ChainCannon({
			...f.config,
			components: {
				...f.config.components,
				preparer: () => {
					throw error;
				},
			},
		});
		await expect(cannon.init()).rejects.toBe(error);
		expect(close).toHaveBeenCalledOnce();
		expect(f.rpc.health()[0].state).toBe("quarantined");
		await cannon.close();
	});

	it("keeps the execution wallet paused after unknown funding until funding settles late", async () => {
		const treasury = createWalletSignerFake("0x3333333333333333333333333333333333333333");
		const f = lifecycleFixture({ treasury });
		f.cannon.use(autoFund, { refundAmountWei: 1_000_000n, minTopUpWei: 100_000n });
		vi.mocked(f.broadcaster.broadcast)
			.mockImplementationOnce(async (input) => {
				const invocation = {
					hash: input.attempt.hash,
					invocationId: "needs-funding",
					invokedAtMs: 0,
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
				};
				await input.beforeInvoke(invocation);
				const rejection = {
					code: "insufficient-funds",
					cause: { name: "RpcError", message: "Insufficient funds" },
				} as const;
				const evidence = { ...invocation, kind: "rejected", rejection } as const;
				await input.onEvidence(evidence);
				return { outcome: "definitively-rejected", rejection, evidence: [evidence] };
			})
			.mockImplementationOnce(async (input) => {
				const invocation = {
					hash: input.attempt.hash,
					invocationId: "funding-unknown",
					invokedAtMs: 0,
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
				};
				await input.beforeInvoke(invocation);
				const evidence = {
					...invocation,
					kind: "unknown",
					cause: { name: "RpcError", message: "Timeout" },
				} as const;
				await input.onEvidence(evidence);
				return { outcome: "unknown", reason: "budget", evidence: [evidence] };
			});
		await expect(
			f.cannon.send(REQUEST, { operationId: "unfunded", wallet: TEST_ADDRESS }),
		).rejects.toBeInstanceOf(SubmissionFailedError);
		await flush();
		const funding = [...f.tracked.values()].find((entry) => entry.ref.wallet === treasury.address);
		expect(funding).toBeDefined();
		await expectWalletStillPaused(f, { operationId: "still-paused" });
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(2);
		if (!funding) return;
		await f.confirm(funding.ref.operationId);
		await flush();
		const resumed = await f.cannon.send(REQUEST, { operationId: "resumed", wallet: TEST_ADDRESS });
		expect(resumed.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});
});
