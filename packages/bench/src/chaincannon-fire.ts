import {
	type FailureCategory,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "@chaincannon/core";
import type { AdvancedChainCannon } from "@chaincannon/core/advanced";
import { failOperation, type RunState, registerOperation } from "./run-ledger.js";
import type { TransactionFactory } from "./types.js";

export interface SubmitOneInput {
	readonly cannon: AdvancedChainCannon;
	readonly run: RunState;
	readonly factory: TransactionFactory;
	readonly iterationIndex: number;
}

/** Core owns admission, signing, broadcast, retry and nonce recovery. */
export async function submitOne(input: SubmitOneInput): Promise<void> {
	const { cannon, run, factory, iterationIndex } = input;
	const operationId = `${run.id}:${iterationIndex}`;
	registerOperation(run, operationId);
	try {
		const ref = await cannon.submitFactory({
			operationId,
			runId: run.id,
			signal: run.submissions.signal,
			factory: (context) => factory({ ...context, iterationIndex }),
		});
		const outcome = run.active.get(operationId);
		if (outcome && outcome !== "failed") run.refs.set(operationId, ref);
	} catch (error) {
		if (error instanceof SubmissionUnknownError) {
			const outcome = run.active.get(operationId);
			if (outcome && outcome !== "failed") run.refs.set(operationId, error.ref);
			return;
		}
		if (error instanceof SubmissionFailedError) {
			failOperation(run, operationId, error.category as FailureCategory);
			return;
		}
		failOperation(run, operationId, "unknown");
	}
}

export function shouldBailout(run: RunState, limit?: number): boolean {
	if (limit === undefined) return false;
	const errors = run.counters.failed + run.counters.reverted + run.counters.dropped;
	if (errors < limit) return false;
	run.producer.abort();
	return true;
}
