import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError } from "../../src/error-classes.js";
import type { GasEvaluation, GasPolicy } from "../../src/interfaces/gas-policy.js";
import { PluginRegistry } from "../../src/lifecycle/plugins.js";
import { publicQuote } from "../../src/lifecycle/public-time.js";
import { fixtureControl, fixtureIntent, fixtureQuote } from "../support/reliability-fixtures.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

function input(): GasEvaluation {
	return {
		operationId: "policy",
		phase: "initial",
		proposed: fixtureIntent({ fees: { type: "legacy", gasPrice: 1n } }),
		quote: publicQuote({ quote: fixtureQuote().quote, anchor: { epochMs: 0, monotonicMs: 0 } }),
		executionFeeBoundWei: 21_000n,
		control: fixtureControl(),
	};
}

describe("final gas policy composition", () => {
	it("isolates confirmed callbacks so one policy cannot suppress later observers", async () => {
		const onConfirmed = vi.fn();
		const diagnostic = vi.fn();
		const f = lifecycleFixture({
			diagnostic,
			gasPolicy: {
				evaluate: () => ({ action: "approve" }),
				onConfirmed: () => {
					throw new InvalidTransactionError({ field: "observer", reason: "invalid" });
				},
			},
		});
		f.cannon.use((context) =>
			context.registerGasPolicy({ evaluate: () => ({ action: "approve" }), onConfirmed }),
		);
		const ref = await f.cannon.send(REQUEST);
		await f.confirm(ref.operationId);
		await flush();
		expect(onConfirmed).toHaveBeenCalledOnce();
		expect(diagnostic).toHaveBeenCalledOnce();
		expect((await f.cannon.waitForConfirmation(ref)).hash).toBe(ref.hashes[0]);
		await f.cannon.close();
	});
	it("rechecks an earlier cap against a later fee override", async () => {
		const cap: GasPolicy = {
			evaluate: ({ executionFeeBoundWei }) =>
				executionFeeBoundWei > 42_000n
					? { action: "reject", reason: "cap exceeded" }
					: { action: "approve" },
		};
		const registry = new PluginRegistry([], cap);
		registry.registerPolicy({
			evaluate: () => ({ action: "approve", fees: { type: "legacy", gasPrice: 3n } }),
		});
		expect(await registry.combinedPolicy().evaluate(input())).toEqual({
			action: "reject",
			reason: "cap exceeded",
		});
	});

	it("rejects conflicting overrides without cycling through policies", async () => {
		const first = vi.fn<GasPolicy["evaluate"]>(() => ({ action: "approve", gas: 25_000n }));
		const second = vi.fn<GasPolicy["evaluate"]>(() => ({ action: "approve", gas: 30_000n }));
		const registry = new PluginRegistry([], { evaluate: first });
		registry.registerPolicy({ evaluate: second });
		expect((await registry.combinedPolicy().evaluate(input())).action).toBe("reject");
		expect(first).toHaveBeenCalledTimes(2);
		expect(second).toHaveBeenCalledOnce();
	});

	it("accepts stable overrides after every policy approves the final candidate", async () => {
		const seen: bigint[] = [];
		const registry = new PluginRegistry([], {
			evaluate: ({ executionFeeBoundWei }) => {
				seen.push(executionFeeBoundWei);
				return { action: "approve" };
			},
		});
		registry.registerPolicy({
			evaluate: () => ({ action: "approve", fees: { type: "legacy", gasPrice: 2n } }),
		});
		expect(await registry.combinedPolicy().evaluate(input())).toEqual({
			action: "approve",
			gas: 21_000n,
			fees: { type: "legacy", gasPrice: 2n },
		});
		expect(seen).toEqual([21_000n, 42_000n]);
	});

	it("does not reevaluate unchanged policies", async () => {
		const evaluate = vi.fn<GasPolicy["evaluate"]>(() => ({ action: "approve" }));
		await new PluginRegistry([], { evaluate }).combinedPolicy().evaluate(input());
		expect(evaluate).toHaveBeenCalledOnce();
	});
});
