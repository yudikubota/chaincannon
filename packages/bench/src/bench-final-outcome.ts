import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";

import { type RunState, updateOutcome } from "./run-ledger.js";

export function recordFinalOutcome(
	run: RunState,
	entry: TransactionLogEntry,
	event: FinalReceiptEvent,
	outcome: "confirmed" | "reverted",
): void {
	const changed = updateOutcome(run, { entry, outcome, finality: event });
	if (changed) {
		run.collector.recordFinalReceipt(event.latency);
		run.collector.recordGas(
			event.finality.receipt.gasUsed,
			event.finality.receipt.effectiveGasPrice,
		);
	}
	run.chain.blockGasLimit = event.finality.observedHead.gasLimit;
	run.chain.gasPrice = event.finality.receipt.effectiveGasPrice;
	const blockDistance = event.finality.observedHead.number - event.finality.receipt.blockNumber;
	const blockTime =
		blockDistance > 0
			? (event.finality.observedHead.timestampSeconds - event.finality.blockTimestampSeconds) /
				blockDistance
			: 0;
	if (blockTime > 0) run.chain.blockTime = blockTime;
	run.blockTracker.record(
		event.finality.receipt.blockNumber,
		event.finality.blockTimestampSeconds,
		event.hash,
		event.finality.receipt.gasUsed,
		entry.operationId,
	);
	if (blockDistance === 0) {
		const blocks = run.blockTracker.getAll();
		const first = blocks[0];
		const last = blocks.at(-1);
		if (first && last && last.blockNumber > first.blockNumber)
			run.chain.blockTime =
				(last.timestamp - first.timestamp) / (last.blockNumber - first.blockNumber);
	}
}
