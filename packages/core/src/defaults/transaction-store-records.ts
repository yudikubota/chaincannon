import type { InternalFinalityEvidence, SubmissionRef } from "../lifecycle-types.js";
import type { OperationRecord } from "../transaction-store-types.js";

/** Deep-cloned and deep-frozen copy. */
export function immutable<T>(value: T): T {
	const copy = structuredClone(value);
	const freeze = (item: unknown): void => {
		if (item === null || typeof item !== "object" || Object.isFrozen(item)) return;
		for (const key of Reflect.ownKeys(item)) freeze(Reflect.get(item, key));
		Object.freeze(item);
	};
	freeze(copy);
	return copy;
}

export function terminal(record: OperationRecord): boolean {
	return ["final", "rejected", "failed-before-broadcast"].includes(record.state.phase);
}

export function aliasKey(chainId: number, hash: string): string {
	return `${chainId}:${hash.toLowerCase()}`;
}

export function recordRef(record: OperationRecord): SubmissionRef | undefined {
	const state = record.state;
	switch (state.phase) {
		case "signed":
		case "broadcast":
		case "included":
		case "final":
			return state.ref;
		case "dropped":
			return state.failure.ref;
		case "rejected":
		case "failed-before-broadcast":
			return state.failure.ref ?? derivedRef(record);
		default:
			return undefined;
	}
}

function derivedRef(record: OperationRecord): SubmissionRef | undefined {
	if (!record.reservation || record.attempts.length === 0) return undefined;
	return {
		operationId: record.operationId,
		chainId: record.wallet.chainId,
		wallet: record.wallet.address,
		nonce: record.reservation.nonce,
		hashes: record.attempts.map((attempt) => attempt.hash),
	};
}

/** Copies only the fields a retained result needs, dropping logs and other receipt payload. */
function compactFinality(finality: InternalFinalityEvidence): InternalFinalityEvidence {
	const { observedHead: head, receipt } = finality;
	return {
		endpointId: finality.endpointId,
		endpointLabel: finality.endpointLabel,
		observedAtMs: finality.observedAtMs,
		blockTimestampSeconds: finality.blockTimestampSeconds,
		canonicalBlockHash: finality.canonicalBlockHash,
		confirmations: finality.confirmations,
		observedHead: {
			number: head.number,
			hash: head.hash,
			timestampSeconds: head.timestampSeconds,
			gasLimit: head.gasLimit,
			baseFeePerGas: head.baseFeePerGas,
		},
		receipt: {
			transactionHash: receipt.transactionHash,
			blockNumber: receipt.blockNumber,
			blockHash: receipt.blockHash,
			status: receipt.status,
			gasUsed: receipt.gasUsed,
			effectiveGasPrice: receipt.effectiveGasPrice,
		},
	};
}

function compactState(record: OperationRecord): OperationRecord["state"] | undefined {
	const state = record.state;
	if (state.phase === "final")
		return { phase: "final", ref: state.ref, finality: compactFinality(state.finality) };
	if (state.phase === "rejected" || state.phase === "failed-before-broadcast")
		return { phase: state.phase, failure: { ...state.failure, ref: recordRef(record) } };
	return undefined;
}

/** A retained terminal result keeps the outcome and reference, not the signed execution history. */
export function retainedTerminal(record: OperationRecord): OperationRecord {
	const state = terminal(record) ? compactState(record) : undefined;
	if (!state) return record;
	return immutable({
		operationId: record.operationId,
		wallet: record.wallet,
		runId: record.runId,
		revision: record.revision,
		createdAtMs: record.createdAtMs,
		updatedAtMs: record.updatedAtMs,
		firstBroadcastAtMs: record.firstBroadcastAtMs,
		timing: record.timing,
		state,
		attempts: [],
		exposures: [],
		replacementsCreated: record.replacementsCreated,
		submitted: record.submitted,
		expired: record.expired,
	});
}
