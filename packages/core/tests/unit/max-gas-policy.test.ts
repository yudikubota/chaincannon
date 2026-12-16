import { describe, expect, it } from "vitest";
import { MaxGasPolicy } from "../../src/defaults/max-gas-policy.js";
import { ConfigurationError } from "../../src/error-classes.js";
import type { GasEvaluation } from "../../src/interfaces/gas-policy.js";
import { fixtureControl, fixtureIntent } from "../support/reliability-fixtures.js";

const evaluation: GasEvaluation = {
	operationId: "op-1",
	phase: "replacement",
	proposed: fixtureIntent({
		gas: 21_000n,
		fees: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 2n },
	}),
	quote: {
		fees: { type: "eip1559", maxFeePerGas: 10n, maxPriorityFeePerGas: 2n },
		blockNumber: 1,
		blockHash: "0xabc",
		quotedAtEpochMs: 0,
		expiresAtEpochMs: 2_000,
	},
	executionFeeBoundWei: 210_000n,
	control: fixtureControl(),
};

describe("MaxGasPolicy", () => {
	it("approves an exact boundary and ignores transaction value", () => {
		const policy = new MaxGasPolicy({
			maxGas: 21_000n,
			maxFeePerGasWei: 10n,
			maxExecutionFeeWei: 210_000n,
		});
		expect(
			policy.evaluate({ ...evaluation, proposed: { ...evaluation.proposed, value: 1_000_000n } }),
		).toEqual({ action: "approve" });
	});

	it("rejects the exact proposed replacement fee and gas limits", () => {
		expect(new MaxGasPolicy({ maxGas: 20_999n }).evaluate(evaluation)).toMatchObject({
			action: "reject",
		});
		expect(new MaxGasPolicy({ maxFeePerGasWei: 9n }).evaluate(evaluation)).toMatchObject({
			action: "reject",
		});
		expect(new MaxGasPolicy({ maxExecutionFeeWei: 209_999n }).evaluate(evaluation)).toMatchObject({
			action: "reject",
		});
	});

	it("evaluates legacy gas price as the fee cap", () => {
		const proposed = fixtureIntent({ fees: { type: "legacy", gasPrice: 11n } });
		expect(
			new MaxGasPolicy({ maxFeePerGasWei: 10n }).evaluate({ ...evaluation, proposed }),
		).toMatchObject({ action: "reject" });
	});

	it("rejects negative policy limits", () => {
		expect(() => new MaxGasPolicy({ maxExecutionFeeWei: -1n })).toThrow(ConfigurationError);
	});
});
