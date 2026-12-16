import { describe, expect, it, vi } from "vitest";
import {
	ConfigurationFrozenError,
	InvalidTransactionError,
	UnreconciledWalletError,
} from "../../src/error-classes.js";
import type { PluginContext } from "../../src/interfaces/plugin.js";
import { AdvancedChainCannon as ChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { autoFund } from "../../src/plugins/auto-fund.js";
import { maxGas } from "../../src/plugins/max-gas.js";
import { createWalletSignerFake } from "../support/fake-pipeline.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("ChainCannon plugins and initialization", () => {
	it("prevents captured unregister callbacks from changing live policies", async () => {
		const f = lifecycleFixture();
		let unregister: (() => void) | undefined;
		f.cannon.use((context) => {
			unregister = context.registerGasPolicy({ evaluate: () => ({ action: "approve" }) });
			return () => unregister?.();
		});
		await f.cannon.init();
		expect(() => unregister?.()).toThrow(ConfigurationFrozenError);
		expect((await f.cannon.close()).cleanupErrors).toEqual([]);
	});

	it("cleans plugins in reverse registration order and records cleanup failures", async () => {
		const f = lifecycleFixture();
		const order: string[] = [];
		f.cannon.use(() => async () => {
			order.push("first");
		});
		f.cannon.use(() => async () => {
			order.push("second");
			throw new InvalidTransactionError({ field: "plugin.cleanup", reason: "invalid" });
		});
		f.cannon.use(() => async () => {
			order.push("third");
		});
		await f.cannon.init();
		const result = await f.cannon.close();
		expect(order).toEqual(["third", "second", "first"]);
		expect(result.cleanupErrors).toHaveLength(1);
		expect(result.cleanupErrors[0].cause.message).toEqual(expect.any(String));
		expect(f.tracker.stop).toHaveBeenCalledOnce();
	});

	it("freezes captured policy and control registration when initialization starts", async () => {
		const f = lifecycleFixture();
		const initialized = deferred<Awaited<ReturnType<typeof f.ledger.initialize>>>();
		vi.mocked(f.ledger.initialize).mockImplementationOnce(() => initialized.promise);
		let context: PluginContext | undefined;
		f.cannon.use((input) => {
			context = input;
			return undefined;
		});
		const starting = f.cannon.init();
		await flush();
		expect(context).toBeDefined();
		expect(() => context?.registerControlHooks({})).toThrow(ConfigurationFrozenError);
		expect(() => context?.registerGasPolicy({ evaluate: () => ({ action: "approve" }) })).toThrow(
			ConfigurationFrozenError,
		);
		initialized.resolve(f.ledger.snapshot({ chainId: 1, address: TEST_ADDRESS }));
		await starting;
		await f.cannon.close();
	});

	it("passes registered maxGas policies to the injected preparer", async () => {
		const f = lifecycleFixture();
		const factory = vi.fn(f.config.components?.preparer);
		const cannon = new ChainCannon({
			...f.config,
			components: { ...f.config.components, preparer: factory },
		});
		cannon.use(maxGas, { maxExecutionFeeWei: 20_000n });
		await cannon.init();
		const evaluation = {
			operationId: "policy",
			phase: "initial",
			proposed: {
				chainId: 1,
				address: TEST_ADDRESS,
				...REQUEST,
				data: "0x",
				gas: 21_000n,
				fees: { type: "legacy", gasPrice: 1n },
			},
			quote: {
				fees: { type: "legacy", gasPrice: 1n },
				blockNumber: 1,
				blockHash: "0xabc",
				quotedAtEpochMs: 0,
				expiresAtEpochMs: 1_000,
			},
			executionFeeBoundWei: 21_000n,
			control: { signal: new AbortController().signal, deadlineMs: 1_000 },
		} as const;
		expect(await factory.mock.calls[0][0].gasPolicy?.evaluate(evaluation)).toMatchObject({
			action: "reject",
			reason: "Execution fee exceeds maxExecutionFeeWei",
		});
		await cannon.close();
	});

	it("funds through reserved maintenance capacity when execution capacity is full", async () => {
		const treasury = createWalletSignerFake("0x3333333333333333333333333333333333333333");
		const f = lifecycleFixture({
			treasury,
			maxInFlight: 1,
			maxTrackedOperations: 1,
			maintenanceSlots: 1,
		});
		vi.mocked(f.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const invocation = {
				hash: input.attempt.hash,
				invocationId: "funding-required",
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
		});
		f.cannon.use(autoFund, { refundAmountWei: 1_000_000n, minTopUpWei: 100_000n });
		const sending = f.cannon.send(REQUEST, { operationId: "needs-funding" });
		await flush();
		const funding = [...f.tracked.values()].find((entry) => entry.ref.wallet === treasury.address);
		expect(funding).toBeDefined();
		if (!funding) return;
		await f.confirm(funding.ref.operationId);
		await flush();
		const ref = await sending;
		expect(ref.operationId).toBe("needs-funding");
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(3);
		await f.confirm(ref.operationId);
		expect((await f.cannon.close()).complete).toBe(true);
	});

	it("passes startupPending to ledger initialization and permits retry after failure", async () => {
		const f = lifecycleFixture({ startupPending: "error" });
		const error = new UnreconciledWalletError({
			wallet: { chainId: 1, address: TEST_ADDRESS },
			latestNonce: 0,
			pendingNonce: 1,
			timeoutMs: 0,
		});
		vi.mocked(f.ledger.initialize).mockRejectedValueOnce(error);
		const first = f.cannon.init();
		const second = f.cannon.init();
		await expect(first).rejects.toBe(error);
		await expect(second).rejects.toBe(error);
		expect(f.ledger.initialize).toHaveBeenCalledOnce();
		expect(vi.mocked(f.ledger.initialize).mock.calls[0][0].startupPending).toBe("error");
		await f.cannon.init();
		expect(f.cannon.state).toBe("open");
		expect(f.ledger.initialize).toHaveBeenCalledTimes(2);
		await f.cannon.close();
	});
});
