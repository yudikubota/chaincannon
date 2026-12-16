import type { ChainCannonPlugin } from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";

export interface ConsoleReporterOptions {
	showConfirmations?: boolean;
	showReverts?: boolean;
	showErrors?: boolean;
	showDrops?: boolean;
}

function receiptLine(event: FinalReceiptEvent): string {
	const receipt = event.finality.receipt;
	const latency = event.latency?.endToEndLatencyMs;
	return `#${receipt.blockNumber} ${event.hash.slice(0, 14)} gas: ${receipt.gasUsed} e2e: ${latency ?? "?"}ms`;
}

function failureLine(entry: TransactionLogEntry, category: string): string {
	return `[${category}] operation=${entry.operationId} wallet=${entry.wallet.address.slice(0, 10)}…`;
}

export const consoleReporter: ChainCannonPlugin<ConsoleReporterOptions> = (context, options) => {
	const opts = {
		showConfirmations: false,
		showReverts: true,
		showErrors: true,
		showDrops: true,
		...options,
	};
	const unregister: Array<() => void> = [];
	if (opts.showConfirmations)
		unregister.push(
			context.observe("confirmed", (event) => console.log(`  ✓ ${receiptLine(event)}`)),
		);
	if (opts.showReverts)
		unregister.push(
			context.observe("reverted", (event) => console.log(`  ✗ REVERTED ${receiptLine(event)}`)),
		);
	if (opts.showErrors) {
		unregister.push(
			context.observe("submissionFailed", ({ entry, failure }) =>
				console.error(`  ⚠ ${failureLine(entry, failure.category)}`),
			),
		);
		unregister.push(
			context.observe("uncertain", ({ entry }) =>
				console.error(`  ⚠ ${failureLine(entry, "unknown")}`),
			),
		);
	}
	if (opts.showDrops)
		unregister.push(
			context.observe("dropped", ({ entry }) =>
				console.log(`  ✗ DROPPED ${failureLine(entry, "dropped")}`),
			),
		);
	return () => {
		for (const remove of unregister) remove();
	};
};
