import { describe, expect, it } from "vitest";
import { validateStoreTransition } from "../../src/defaults/transaction-store-validation.js";
import { InvalidTransactionError } from "../../src/error-classes.js";
import type { ExposureSummary } from "../../src/rpc-types.js";
import {
	fixtureAttempt,
	fixtureOperationRecord,
	fixtureRef,
	fixtureReservation,
} from "../support/reliability-fixtures.js";

function record(broadcastInvocationCount?: number) {
	const attempt = fixtureAttempt();
	const exposure: ExposureSummary = {
		hash: attempt.hash,
		invocationCount: 2,
		broadcastInvocationCount,
		rejectionCount: 0,
		accepted: false,
		uncertain: true,
	};
	return fixtureOperationRecord({
		state: { phase: "broadcast", ref: fixtureRef(), outcome: "ambiguous" },
		attempts: [attempt],
		reservation: fixtureReservation(),
		exposures: [exposure],
	});
}

describe("stored transport invocation count", () => {
	it("treats an absent count as zero and permits monotonically increasing handoff counts", () => {
		expect(() => validateStoreTransition(record(), record(0))).not.toThrow();
		expect(() => validateStoreTransition(record(0), record(1))).not.toThrow();
		expect(() => validateStoreTransition(record(1), record(2))).not.toThrow();
	});
	it.each([undefined, 0])("rejects resetting one recorded handoff to %s", (count) => {
		expect(() => validateStoreTransition(record(1), record(count))).toThrow(
			InvalidTransactionError,
		);
	});
	it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 3])(
		"rejects invalid or unreserved count %s",
		(count) => {
			expect(() => validateStoreTransition(record(), record(count))).toThrow(
				InvalidTransactionError,
			);
		},
	);
});
