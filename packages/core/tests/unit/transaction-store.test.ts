import { describe, expect, it } from "vitest";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import {
	DuplicateOperationError,
	InvalidTransactionError,
	OperationCancelledError,
	RevisionConflictError,
	TrackedCapacityError,
} from "../../src/error-classes.js";
import type { InternalFinalityEvidence } from "../../src/lifecycle-types.js";
import type { OperationRecord, TransitionOperation } from "../../src/transaction-store-types.js";
import { FakeClock } from "../support/fake-clock.js";
import {
	fixtureAttempt,
	fixtureQuote,
	fixtureRef,
	fixtureReservation,
	fixtureWallet,
} from "../support/reliability-fixtures.js";

function store(
	clock: FakeClock,
	retentionMaxEntries = 2,
	maxTrackedOperations = 2,
): InMemoryTransactionStore {
	return new InMemoryTransactionStore({
		clock,
		retentionTtlMs: 60,
		retentionMaxEntries,
		maxTrackedOperations,
	});
}

function next(
	record: OperationRecord,
	changes: Partial<TransitionOperation["next"]>,
): TransitionOperation["next"] {
	const {
		operationId: _id,
		wallet: _wallet,
		runId: _runId,
		revision: _revision,
		createdAtMs: _created,
		updatedAtMs: _updated,
		...base
	} = record;
	return { ...base, ...changes };
}

function move(
	target: InMemoryTransactionStore,
	record: OperationRecord,
	changes: Partial<TransitionOperation["next"]>,
): OperationRecord {
	return target.transition({
		operationId: record.operationId,
		expectedRevision: record.revision,
		next: next(record, changes),
	});
}

function signed(target: InMemoryTransactionStore, operationId = "op-1"): OperationRecord {
	const wallet = fixtureWallet();
	const quote = fixtureQuote({ operationId });
	const reservation = fixtureReservation({ operationId });
	const attempt = fixtureAttempt();
	let record = target.create({ operationId, wallet, runId: "run-a" });
	record = move(target, record, {
		state: { phase: "prepared", quoted: quote },
		intent: quote.intent,
	});
	record = move(target, record, {
		state: { phase: "reserved", quoted: quote, reservation },
		reservation,
	});
	return move(target, record, {
		state: { phase: "signed", ref: fixtureRef({ operationId }) },
		attempts: [attempt],
	});
}

const finality: InternalFinalityEvidence = {
	endpointId: "rpc-1",
	endpointLabel: "https://rpc.invalid",
	observedAtMs: 10,
	blockTimestampSeconds: 1,
	receipt: {
		transactionHash: "0xabc",
		blockNumber: 1,
		blockHash: "0xdef",
		status: 1,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	},
	canonicalBlockHash: "0xdef",
	observedHead: { number: 1, hash: "0xdef", timestampSeconds: 1, gasLimit: 30_000_000n },
	confirmations: 1,
};

describe("InMemoryTransactionStore", () => {
	it("creates frozen snapshots and rejects duplicate or excess unresolved IDs", () => {
		const target = store(new FakeClock(), 2, 1);
		const first = target.create({ operationId: "op-1", wallet: fixtureWallet() });
		expect(first).toMatchObject({ revision: 0, timing: { createdAtEpochMs: 1_700_000_000_000 } });
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(first.state)).toBe(true);
		expect(() => target.create({ operationId: "op-1", wallet: fixtureWallet() })).toThrow(
			DuplicateOperationError,
		);
		expect(() => target.create({ operationId: "op-2", wallet: fixtureWallet() })).toThrow(
			TrackedCapacityError,
		);
	});

	it("wakes revision waiters and indexes hashes by chain", async () => {
		const target = store(new FakeClock());
		const previous = signed(target);
		const waiter = target.waitForChange({
			operationId: "op-1",
			afterRevision: previous.revision,
			signal: new AbortController().signal,
		});
		const current = move(target, previous, {
			state: { phase: "broadcast", ref: fixtureRef(), outcome: "accepted" },
			submitted: true,
		});
		expect(await waiter).toBe(current);
		expect(target.findByHash({ chainId: 1, hash: "0xabc" })).toBe(current);
		expect(target.findByHash({ chainId: 2, hash: "0xabc" })).toBeUndefined();
		expect(() =>
			target.transition({
				operationId: "op-1",
				expectedRevision: previous.revision,
				next: next(current, {}),
			}),
		).toThrow(RevisionConflictError);
		expect(() => move(target, current, { submitted: false })).toThrow(InvalidTransactionError);
		expect(() =>
			move(target, current, {
				state: { phase: "included", ref: fixtureRef({ nonce: 5 }), inclusion: finality },
			}),
		).toThrow(InvalidTransactionError);
	});

	it("allows an unexposed reservation to be cleared for a fresh quote", () => {
		const target = store(new FakeClock());
		const quote = fixtureQuote();
		const reservation = fixtureReservation();
		let record = target.create({ operationId: "op-1", wallet: fixtureWallet() });
		record = move(target, record, {
			state: { phase: "prepared", quoted: quote },
			intent: quote.intent,
		});
		const foreign = fixtureReservation({ address: "0x3333333333333333333333333333333333333333" });
		expect(() =>
			move(target, record, {
				state: { phase: "reserved", quoted: quote, reservation: foreign },
				reservation: foreign,
			}),
		).toThrow(InvalidTransactionError);
		record = move(target, record, {
			state: { phase: "reserved", quoted: quote, reservation },
			reservation,
		});
		const fresh = fixtureQuote({ quote: { ...quote.quote, expiresAtMs: 4_000 } });
		record = move(target, record, {
			state: { phase: "prepared", quoted: fresh },
			reservation: undefined,
		});
		expect(record.state.phase).toBe("prepared");
		expect(record.reservation).toBeUndefined();
		expect(record.attempts).toHaveLength(0);
	});

	it("removes only an aborted waiter, and resolves terminal waiters before immediate eviction", async () => {
		const target = store(new FakeClock(), 0);
		let record = signed(target);
		const controller = new AbortController();
		const aborted = target.waitForChange({
			operationId: "op-1",
			afterRevision: record.revision,
			signal: controller.signal,
		});
		const rejection = expect(aborted).rejects.toBeInstanceOf(OperationCancelledError);
		controller.abort();
		await rejection;
		expect(target.stats().waiters).toBe(0);
		record = move(target, record, {
			state: { phase: "broadcast", ref: fixtureRef(), outcome: "ambiguous" },
		});
		const waiting = target.waitForChange({
			operationId: "op-1",
			afterRevision: record.revision,
			signal: new AbortController().signal,
		});
		const failure = {
			operationId: "op-1",
			outcome: "not-submitted" as const,
			stage: "rejection" as const,
			category: "rpc-rejected" as const,
			message: "rejected",
		};
		const terminal = move(target, record, { state: { phase: "rejected", failure } });
		expect(await waiting).toBe(terminal);
		expect(target.get({ operationId: "op-1" })).toBeUndefined();
		expect(target.stats().hashAliases).toBe(0);
	});

	it("exports quarantined operations and permits late inclusion and finality", () => {
		const clock = new FakeClock();
		const target = store(clock);
		let record = signed(target);
		record = move(target, record, {
			state: { phase: "broadcast", ref: fixtureRef(), outcome: "ambiguous" },
		});
		record = move(target, record, {
			state: {
				phase: "dropped",
				failure: { outcome: "unknown", ref: fixtureRef(), reason: "tracking-deadline" },
			},
			expired: true,
		});
		expect(target.exportUnresolved({ runId: "run-a" })).toMatchObject([
			{ ref: { operationId: "op-1" }, state: "dropped" },
		]);
		expect(target.exportUnresolved({ runId: "run-b" })).toEqual([]);
		record = move(target, record, {
			state: { phase: "included", ref: fixtureRef(), inclusion: finality },
		});
		record = move(target, record, { state: { phase: "final", ref: fixtureRef(), finality } });
		expect(record.expired).toBe(true);
		expect(target.stats()).toMatchObject({ unresolved: 0, terminal: 1, hashAliases: 0 });
		clock.advance(60);
		expect(target.prune().evictedOperationIds).toEqual(["op-1"]);
		expect(target.stats().hashAliases).toBe(0);
	});

	it("retains a minimal terminal record while preserving unresolved recovery data", () => {
		const target = store(new FakeClock());
		let record = signed(target);
		const serialized = record.attempts[0]!.serialized;
		record = move(target, record, {
			state: { phase: "broadcast", ref: fixtureRef(), outcome: "accepted" },
		});
		expect(target.exportUnresolved({})[0]?.attempts[0]?.serialized).toBe(serialized);
		const withLogs = {
			...finality,
			receipt: { ...finality.receipt, logs: [{ data: "sensitive-log" }] },
		};
		record = move(target, record, {
			state: { phase: "included", ref: fixtureRef(), inclusion: withLogs },
		});
		const final = move(target, record, {
			state: { phase: "final", ref: fixtureRef(), finality: withLogs },
		});
		const retained = target.get({ operationId: record.operationId })!;
		expect(final.attempts).toHaveLength(1);
		expect(retained).toMatchObject({
			state: { phase: "final", ref: fixtureRef(), finality: { receipt: finality.receipt } },
			attempts: [],
			exposures: [],
		});
		expect("intent" in retained).toBe(false);
		expect("reservation" in retained).toBe(false);
		expect("trackingDeadlineMs" in retained).toBe(false);
		if (retained.state.phase !== "final") throw new Error("Expected final record");
		expect(Object.keys(retained.state.finality.receipt)).toEqual([
			"transactionHash",
			"blockNumber",
			"blockHash",
			"status",
			"gasUsed",
			"effectiveGasPrice",
		]);
		expect(target.findByHash({ chainId: 1, hash: "0xabc" })).toBeUndefined();
		expect(target.exportUnresolved({})).toEqual([]);
		expect(() =>
			target.create({ operationId: record.operationId, wallet: fixtureWallet() }),
		).toThrow(DuplicateOperationError);
	});

	it("keeps the signed reference but drops attempt data after definite failure", () => {
		const target = store(new FakeClock());
		const record = signed(target);
		const failure = {
			operationId: record.operationId,
			outcome: "not-submitted" as const,
			stage: "signing" as const,
			category: "checkpoint" as const,
			message: "checkpoint failed",
		};
		move(target, record, { state: { phase: "failed-before-broadcast", failure } });
		const retained = target.get({ operationId: record.operationId })!;
		expect(retained.attempts).toEqual([]);
		expect(retained.state).toMatchObject({
			phase: "failed-before-broadcast",
			failure: { ref: fixtureRef() },
		});
		expect(
			target.create({ operationId: record.operationId, wallet: fixtureWallet() }),
		).toMatchObject({ revision: 0, state: { phase: "preparing" } });
	});

	it("evicts only retained terminal entries in least-recently-used order", () => {
		const target = store(new FakeClock(), 2, 1);
		const fail = (operationId: string) => {
			const created = target.create({ operationId, wallet: fixtureWallet() });
			return move(target, created, {
				state: {
					phase: "failed-before-broadcast",
					failure: {
						operationId,
						outcome: "not-submitted",
						stage: "preparation",
						category: "validation",
						message: "invalid",
					},
				},
			});
		};
		fail("one");
		fail("two");
		expect(target.get({ operationId: "one" })).toBeDefined();
		fail("three");
		expect(target.get({ operationId: "two" })).toBeUndefined();
		expect(target.get({ operationId: "one" })).toBeDefined();
		expect(target.stats()).toMatchObject({ unresolved: 0, terminal: 2 });
	});

	it("expires terminal records by completion time even after LRU reads", () => {
		const clock = new FakeClock();
		const target = store(clock, 2, 1);
		const fail = (operationId: string) => {
			const record = target.create({ operationId, wallet: fixtureWallet() });
			move(target, record, {
				state: {
					phase: "failed-before-broadcast",
					failure: {
						operationId,
						outcome: "not-submitted",
						stage: "preparation",
						category: "validation",
						message: "invalid",
					},
				},
			});
		};
		fail("older");
		clock.advance(10);
		fail("newer");
		expect(target.get({ operationId: "older" })).toBeDefined();
		clock.advance(50);
		expect(target.prune().evictedOperationIds).toEqual(["older"]);
		expect(target.get({ operationId: "newer" })).toBeDefined();
		clock.advance(10);
		expect(target.prune().evictedOperationIds).toEqual(["newer"]);
	});
});
