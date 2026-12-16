import { writeFile } from "node:fs/promises";
import type { FailureCategory } from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedIncludedEvent as IncludedEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";
import type { BlockStats } from "./block-tracker.js";
import type { TheoreticalAnalysis } from "./theoretical.js";
import type { Result } from "./types.js";
import { DEFAULT_BENCH_HISTORY_LIMIT } from "./types.js";

export interface ReportTransactionEntry {
	readonly entry: TransactionLogEntry;
	readonly outcome: "submitted" | "confirmed" | "reverted" | "failed" | "dropped" | "unresolved";
	readonly finality?: FinalReceiptEvent;
	readonly included?: IncludedEvent;
	readonly failureCategory?: FailureCategory;
}

export interface ReportHistoryMetadata {
	readonly historyLimit: number;
	readonly historyTotal: number;
	readonly historyTruncated: number;
}

export interface SerializableTransactionLogEntry {
	operationId: string;
	runId?: string;
	revision: number;
	chainId: number;
	wallet: string;
	nonce?: number;
	txHash?: string;
	hashes: string[];
	signedAttempts: number;
	broadcastInvocationCount: number;
	endpointLabels: string[];
	createdAtEpochMs: number;
	firstBroadcastAtEpochMs?: number;
	updatedAtEpochMs: number;
	phase: TransactionLogEntry["phase"];
	outcome: ReportTransactionEntry["outcome"];
	blockNumber?: number;
	blockTimestamp?: number;
	gasUsed?: string;
	effectiveGasPrice?: string;
	submissionLatencyMs?: number;
	inclusionLatencyMs?: number;
	finalityLatencyMs?: number;
	endToEndLatencyMs?: number;
	failureCategory?: FailureCategory;
}

export interface CostSummary {
	/** Cost from retained final receipts. History truncation may omit older receipts. */
	totalGasUsed: string;
	totalGasCostWei: string;
	totalGasCostEth: string;
	transactionsCosted: number;
}

export interface ReportData extends ReportHistoryMetadata {
	version: string;
	timestamp: string;
	result: SerializableResult;
	blocks: BlockStats[];
	theoretical: TheoreticalAnalysis | null;
	transactions: SerializableTransactionLogEntry[];
	cost: CostSummary;
}

export type SerializableResult = Omit<Result, "chain"> & {
	chain: Omit<Result["chain"], "blockGasLimit" | "gasPrice"> & {
		blockGasLimit: string;
		gasPrice: string;
	};
};

export function buildReportData(
	result: Result,
	blocks: BlockStats[],
	theoretical: TheoreticalAnalysis | null,
	history: readonly ReportTransactionEntry[] = [],
	metadata: ReportHistoryMetadata = {
		historyLimit: DEFAULT_BENCH_HISTORY_LIMIT,
		historyTotal: history.length,
		historyTruncated: Math.max(0, history.length - DEFAULT_BENCH_HISTORY_LIMIT),
	},
): ReportData {
	const limit = Math.max(0, Math.floor(metadata.historyLimit));
	const retained = limit > 0 ? history.slice(-limit) : [];
	const truncatedHere = history.length - retained.length;
	return {
		version: "3.0.0",
		timestamp: new Date().toISOString(),
		result: serializeResult(result),
		blocks: blocks.map((block) => ({ ...block, txHashes: [...block.txHashes] })),
		theoretical,
		transactions: retained.map(serializeTransaction),
		cost: computeCostSummary(retained),
		historyLimit: limit,
		historyTotal: Math.max(metadata.historyTotal, history.length),
		historyTruncated: Math.max(
			metadata.historyTruncated,
			metadata.historyTotal - retained.length,
			truncatedHere,
		),
	};
}

function serializeTransaction(row: ReportTransactionEntry): SerializableTransactionLogEntry {
	const { entry, finality, included } = row;
	const evidence = finality?.finality ?? included?.inclusion;
	const endpointLabels = new Set<string>();
	for (const attempt of entry.attempts) {
		if (attempt.endpoint) endpointLabels.add(credentialFreeLabel(attempt.endpoint.endpointLabel));
	}
	if (evidence) endpointLabels.add(credentialFreeLabel(evidence.endpointLabel));

	return {
		operationId: entry.operationId,
		runId: entry.runId,
		revision: entry.revision,
		chainId: entry.wallet.chainId,
		wallet: entry.wallet.address,
		nonce: entry.ref?.nonce,
		txHash: finality?.hash ?? included?.hash ?? entry.ref?.hashes.at(-1),
		hashes: entry.ref ? [...entry.ref.hashes] : entry.attempts.map((attempt) => attempt.hash),
		signedAttempts: entry.attempts.length,
		broadcastInvocationCount: entry.broadcastInvocationCount,
		endpointLabels: [...endpointLabels],
		createdAtEpochMs: entry.createdAtEpochMs,
		firstBroadcastAtEpochMs: entry.firstBroadcastAtEpochMs,
		updatedAtEpochMs: entry.updatedAtEpochMs,
		phase: entry.phase,
		outcome: row.outcome,
		blockNumber: evidence?.receipt.blockNumber,
		blockTimestamp: evidence?.blockTimestampSeconds,
		gasUsed: evidence?.receipt.gasUsed.toString(),
		effectiveGasPrice: evidence?.receipt.effectiveGasPrice.toString(),
		submissionLatencyMs: finality?.latency?.submissionLatencyMs,
		inclusionLatencyMs: finality?.latency?.inclusionLatencyMs,
		finalityLatencyMs: finality?.latency?.finalityLatencyMs,
		endToEndLatencyMs: finality?.latency?.endToEndLatencyMs,
		failureCategory: row.failureCategory,
	};
}

function credentialFreeLabel(label: string): string {
	try {
		return new URL(label).hostname;
	} catch {
		return /^[\w .-]+$/.test(label) ? label : "rpc";
	}
}

/** Use a detached log copy so callers and streaming sinks never receive endpoint URLs. */
export function sanitizeTransactionLogEntry(entry: TransactionLogEntry): TransactionLogEntry {
	return {
		...entry,
		attempts: entry.attempts.map((attempt) => ({
			...attempt,
			endpoint: attempt.endpoint ? sanitizeEndpoint(attempt.endpoint) : undefined,
		})),
	};
}

function sanitizeEndpoint<T extends { endpointId: string; endpointLabel: string }>(value: T): T {
	return {
		...value,
		endpointId: credentialFreeLabel(value.endpointId),
		endpointLabel: credentialFreeLabel(value.endpointLabel),
	};
}

export function sanitizeReportTransactionEntry(
	row: ReportTransactionEntry,
): ReportTransactionEntry {
	return {
		...row,
		entry: sanitizeTransactionLogEntry(row.entry),
		finality: row.finality
			? { ...row.finality, finality: sanitizeEndpoint(row.finality.finality) }
			: undefined,
		included: row.included
			? { ...row.included, inclusion: sanitizeEndpoint(row.included.inclusion) }
			: undefined,
	};
}

function computeCostSummary(history: readonly ReportTransactionEntry[]): CostSummary {
	let gasUsed = 0n;
	let gasCost = 0n;
	let count = 0;
	for (const row of history) {
		const receipt = row.finality?.finality.receipt;
		if (!receipt || (row.outcome !== "confirmed" && row.outcome !== "reverted")) continue;
		gasUsed += receipt.gasUsed;
		gasCost += receipt.gasUsed * receipt.effectiveGasPrice;
		count++;
	}
	const eth = Number(gasCost) / 1e18;
	return {
		totalGasUsed: gasUsed.toString(),
		totalGasCostWei: gasCost.toString(),
		totalGasCostEth: eth >= 0.000001 ? `${eth.toFixed(8)} ETH` : `${gasCost} wei`,
		transactionsCosted: count,
	};
}

function serializeResult(result: Result): SerializableResult {
	return {
		...result,
		summary: { ...result.summary, errors: { ...result.summary.errors } },
		phases: result.phases.map((phase) => ({ ...phase })),
		chain: {
			...result.chain,
			blockGasLimit: result.chain.blockGasLimit.toString(),
			gasPrice: result.chain.gasPrice.toString(),
		},
	};
}

export async function saveReport(data: ReportData, filePath: string): Promise<void> {
	await writeFile(filePath, JSON.stringify(data, bigintReplacer, 2), "utf-8");
}

function bigintReplacer(_key: string, value: unknown): unknown {
	return typeof value === "bigint" ? value.toString() : value;
}
