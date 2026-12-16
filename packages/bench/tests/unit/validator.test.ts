import { describe, expect, it } from "vitest";
import { BenchValidationError } from "../../src/errors.js";
import type { FireOptions } from "../../src/types.js";
import { validateFireOptions } from "../../src/validator.js";
import { REQUEST } from "./chaincannon-bench-fixture.js";

const valid: FireOptions = { duration: 10, rate: 10, transaction: () => REQUEST };

describe("validateFireOptions", () => {
	it("accepts a single-rate duration or amount", () => {
		expect(() => validateFireOptions(valid)).not.toThrow();
		expect(() =>
			validateFireOptions({ transaction: valid.transaction, amount: 5, rate: 10 }),
		).not.toThrow();
	});

	it.each([
		["duration/amount", { ...valid, amount: 100 }],
		["rate/phases", { ...valid, phases: [{ duration: 10, rate: 10 }] }],
		["amount", { ...valid, duration: undefined, amount: -1 }],
		["amount", { ...valid, duration: undefined, amount: 1.5 }],
		["duration", { ...valid, duration: 0 }],
		["rate", { ...valid, rate: Number.POSITIVE_INFINITY }],
	])("rejects invalid %s options", (field, options) => {
		expect(() => validateFireOptions(options)).toThrow(BenchValidationError);
		expect(() => validateFireOptions(options)).toThrow(field);
	});

	it("rejects a non-function transaction", () => {
		const options = { ...valid, transaction: "invalid" } as unknown as FireOptions;
		expect(() => validateFireOptions(options)).toThrow("transaction");
	});

	it("validates each phase and ramp rate", () => {
		const base = { transaction: valid.transaction, phases: [{ duration: 1, rate: 10 }] };
		expect(() => validateFireOptions(base)).not.toThrow();
		expect(() =>
			validateFireOptions({
				...base,
				phases: [
					{ duration: 1, rate: 10 },
					{ duration: 2, rate: 10, rampTo: 50 },
				],
			}),
		).not.toThrow();
		expect(() => validateFireOptions({ ...base, phases: [] })).toThrow("phases");
		expect(() => validateFireOptions({ ...base, phases: [{ duration: 0, rate: 10 }] })).toThrow(
			"duration",
		);
		expect(() => validateFireOptions({ ...base, phases: [{ duration: 1, rate: -1 }] })).toThrow(
			"rate",
		);
		expect(() =>
			validateFireOptions({ ...base, phases: [{ duration: 1, rate: 10, rampTo: -1 }] }),
		).toThrow("rampTo");
	});
});
