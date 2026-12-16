import { expect, it } from "vitest";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import { DuplicateOperationError } from "../../src/error-classes.js";
import type { SubmissionRef } from "../../src/lifecycle-types.js";
import type { OperationRecord, TransitionOperation } from "../../src/transaction-store-types.js";
import { FakeClock } from "../support/fake-clock.js";
import {
	fixtureAttempt,
	fixtureQuote,
	fixtureRef,
	fixtureReservation,
	fixtureWallet,
} from "../support/reliability-fixtures.js";

it("protects a signed operation and allows a fresh start after definite terminal failure", () => {
	const target = new InMemoryTransactionStore({
		clock: new FakeClock(),
		retentionTtlMs: 60,
		retentionMaxEntries: 2,
		maxTrackedOperations: 2,
	});
	const operationId = "duplicate-store";
	const wallet = fixtureWallet();
	const quote = fixtureQuote({ operationId });
	const reservation = fixtureReservation({ operationId });
	const ref = fixtureRef({ operationId });
	const create = () => target.create({ operationId, wallet });
	function duplicateRef(): SubmissionRef | undefined {
		try {
			create();
		} catch (error) {
			expect(error).toBeInstanceOf(DuplicateOperationError);
			return (error as DuplicateOperationError).ref;
		}
		return expect.fail("Expected DuplicateOperationError");
	}
	function move(
		record: OperationRecord,
		changes: Partial<TransitionOperation["next"]>,
	): OperationRecord {
		const {
			operationId: _id,
			wallet: _wallet,
			runId: _runId,
			revision: _revision,
			createdAtMs: _created,
			updatedAtMs: _updated,
			...base
		} = record;
		return target.transition({
			operationId,
			expectedRevision: record.revision,
			next: { ...base, ...changes },
		});
	}
	let record = create();
	expect(duplicateRef()).toBeUndefined();
	record = move(record, { state: { phase: "prepared", quoted: quote }, intent: quote.intent });
	record = move(record, {
		state: { phase: "reserved", quoted: quote, reservation },
		reservation,
	});
	record = move(record, { state: { phase: "signed", ref }, attempts: [fixtureAttempt()] });
	expect(duplicateRef()).toEqual(ref);
	record = move(record, {
		state: {
			phase: "failed-before-broadcast",
			failure: {
				operationId,
				outcome: "not-submitted",
				stage: "checkpoint",
				category: "checkpoint",
				message: "Checkpoint failed",
			},
		},
	});
	expect(record.attempts).toHaveLength(1);
	expect(create()).toMatchObject({ revision: 0, state: { phase: "preparing" }, attempts: [] });
	expect(target.findByHash({ chainId: 1, hash: ref.hashes[0] })).toBeUndefined();
});
