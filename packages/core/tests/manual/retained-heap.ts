// Run with: node --expose-gc --import tsx tests/manual/retained-heap.ts

import { SystemClock } from "../../src/defaults/system-clock.js";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import type { OperationRecord, TransitionOperation } from "../../src/transaction-store-types.js";
import {
	fixtureAttempt,
	fixtureIntent,
	fixtureRef,
	fixtureReservation,
	fixtureWallet,
} from "../support/reliability-fixtures.js";

const count = 2_000;
const clock = new SystemClock();
const store = new InMemoryTransactionStore({
	clock,
	maxTrackedOperations: count,
	retentionMaxEntries: count,
	retentionTtlMs: 600_000,
});

function heap(): number {
	if (!globalThis.gc) throw new Error("Run with --expose-gc");
	globalThis.gc();
	globalThis.gc();
	return process.memoryUsage().heapUsed;
}
function move(
	record: OperationRecord,
	changes: Partial<TransitionOperation["next"]>,
): OperationRecord {
	return store.transition({
		operationId: record.operationId,
		expectedRevision: record.revision,
		next: { ...record, ...changes },
	});
}

const baseline = heap();
for (let index = 0; index < count; index++) {
	const id = `heap-${index}`;
	const hash = `0x${index.toString(16).padStart(64, "0")}` as const;
	const data = `0x${index.toString(16).padStart(8, "0")}${"ab".repeat(1_024)}` as const;
	const intent = fixtureIntent({ data });
	const reservation = fixtureReservation({ operationId: id, reservationId: id, nonce: index });
	const ref = fixtureRef({ operationId: id, nonce: index, hashes: [hash] });
	const attempt = fixtureAttempt({
		hash,
		serialized: data,
		transaction: { ...intent, nonce: index },
	});
	const quoted = {
		operationId: id,
		intent,
		quote: {
			fees: intent.fees,
			blockNumber: 1,
			blockHash: hash,
			quotedAtMs: 0,
			expiresAtMs: 10_000,
		},
	};
	let record = store.create({ operationId: id, wallet: fixtureWallet() });
	record = move(record, { intent, state: { phase: "prepared", quoted } });
	record = move(record, {
		reservation,
		state: { phase: "reserved", quoted, reservation },
	});
	move(record, { attempts: [attempt], state: { phase: "signed", ref } });
}
const unresolved = heap();
for (let index = 0; index < count; index++) {
	const id = `heap-${index}`;
	let record = store.get({ operationId: id })!;
	const ref = fixtureRef({ operationId: id, nonce: index, hashes: [record.attempts[0]!.hash] });
	const finality = {
		endpointId: "rpc",
		endpointLabel: "rpc",
		observedAtMs: clock.now(),
		blockTimestampSeconds: 1,
		receipt: {
			transactionHash: ref.hashes[0]!,
			blockNumber: index + 1,
			blockHash: ref.hashes[0]!,
			status: 1 as const,
			gasUsed: 21_000n,
			effectiveGasPrice: 1n,
		},
		canonicalBlockHash: ref.hashes[0]!,
		observedHead: {
			number: index + 1,
			hash: ref.hashes[0]!,
			timestampSeconds: 1,
			gasLimit: 30_000_000n,
		},
		confirmations: 1,
	};
	record = move(record, { state: { phase: "included", ref, inclusion: finality } });
	move(record, { state: { phase: "final", ref, finality } });
}
const terminal = heap();
console.log(`Unresolved: ${((unresolved - baseline) / count).toFixed(0)} bytes/operation`);
console.log(`Terminal: ${((terminal - baseline) / count).toFixed(0)} bytes/operation`);
console.log(`Store: ${JSON.stringify(store.stats())}`);
