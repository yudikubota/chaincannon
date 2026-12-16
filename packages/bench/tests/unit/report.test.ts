import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "@chaincannon/core/advanced";

import { describe, expect, it } from "vitest";
import { buildReportData, type ReportTransactionEntry } from "../../src/report.js";
import { formatReport } from "../../src/report-formatter.js";
import { analyzeTheoreticalMax } from "../../src/theoretical.js";
import type { Percentiles, Result } from "../../src/types.js";

const wallet = "0x1111111111111111111111111111111111111111" as const;
const hash = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const blockHash = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;

function percentiles(): Percentiles {
	return { min: 10, p50: 50, p95: 95, p99: 99, max: 200, avg: 60, count: 100 };
}

function makeResult(): Result {
	return {
		summary: {
			totalOperations: 100,
			totalSubmitted: 98,
			totalConfirmed: 95,
			totalReverted: 2,
			totalFailed: 2,
			totalDropped: 0,
			totalUnresolved: 1,
			totalSignedAttempts: 101,
			submissionTps: 10,
			settlementTps: 9.5,
			endToEndTps: 9,
			theoreticalTps: 15,
			efficiency: 0.6,
			submissionLatency: percentiles(),
			inclusionLatency: percentiles(),
			finalityLatency: percentiles(),
			endToEndLatency: percentiles(),
			gasUsed: percentiles(),
			gasPrice: percentiles(),
			errors: { rpc: 2 },
			walletsUsed: 5,
		},
		phases: [
			{
				phaseIndex: 0,
				duration: 10,
				targetRate: 10,
				actualRate: 9.5,
				submitted: 98,
				confirmed: 95,
				failed: 2,
				submissionLatency: percentiles(),
				endToEndLatency: percentiles(),
				inFlightPeak: 4,
				inFlightAtEnd: 1,
				overshoot: false,
			},
		],
		chain: { chainId: 84532, blockGasLimit: 30_000_000n, blockTime: 2, gasPrice: 1_000_000_000n },
		startedAt: 1700000000000,
		endedAt: 1700000010000,
		duration: 10,
		activeDuration: 9,
		sendingDuration: 8,
	};
}

function makeEntry(operationId: string): TransactionLogEntry {
	return {
		operationId,
		wallet: { chainId: 84532, address: wallet },
		runId: "run-1",
		revision: 3,
		phase: "final",
		broadcastInvocationCount: 2,
		ref: { operationId, chainId: 84532, wallet, nonce: 1, hashes: [hash] },
		attempts: [
			{
				hash,
				fees: { type: "legacy", gasPrice: 1_000_000_000n },
				createdAtEpochMs: 10,
				state: "final",
				endpoint: { endpointId: "rpc-1", endpointLabel: "https://rpc.example.test" },
			},
		],
		createdAtEpochMs: 10,
		updatedAtEpochMs: 2500,
		firstBroadcastAtEpochMs: 20,
		timing: { createdAtEpochMs: 1700000000000, firstBroadcastAtEpochMs: 1700000000020 },
	};
}

function makeFinality(operationId: string, gasUsed = 21000n): FinalReceiptEvent {
	return {
		operationId,
		revision: 3,
		ref: { operationId, chainId: 84532, wallet, nonce: 1, hashes: [hash] },
		hash,
		late: false,
		runId: "run-1",
		finality: {
			endpointId: "rpc-1",
			endpointLabel: "https://rpc.example.test",
			receipt: {
				transactionHash: hash,
				blockNumber: 100,
				blockHash,
				status: 1,
				gasUsed,
				effectiveGasPrice: 1_000_000_000n,
			},
			blockTimestampSeconds: 1700000002,
			observedAtEpochMs: 2500,
			canonicalBlockHash: blockHash,
			observedHead: {
				number: 102,
				hash: blockHash,
				timestampSeconds: 1700000004,
				gasLimit: 30_000_000n,
			},
			confirmations: 2,
		},
		latency: {
			submissionLatencyMs: 50,
			inclusionLatencyMs: 2000,
			finalityLatencyMs: 500,
			endToEndLatencyMs: 2500,
		},
	};
}

function makeHistory(operationId = "op-1", gasUsed = 21000n): ReportTransactionEntry {
	return {
		entry: makeEntry(operationId),
		outcome: "confirmed",
		finality: makeFinality(operationId, gasUsed),
	};
}

describe("buildReportData", () => {
	it("serializes chain and receipt bigints and computes retained receipt costs", () => {
		const data = buildReportData(makeResult(), [], null, [
			makeHistory("op-1"),
			makeHistory("op-2", 42000n),
		]);
		expect(data.version).toBe("3.0.0");
		expect(data.result.chain.blockGasLimit).toBe("30000000");
		expect(data.transactions[0]?.gasUsed).toBe("21000");
		expect(data.cost).toMatchObject({
			totalGasUsed: "63000",
			totalGasCostWei: "63000000000000",
			transactionsCosted: 2,
		});
	});

	it("keeps operation history bounded and exposes truncation", () => {
		const history = [makeHistory("op-1"), makeHistory("op-2"), makeHistory("op-3")];
		const data = buildReportData(makeResult(), [], null, history, {
			historyLimit: 2,
			historyTotal: 3,
			historyTruncated: 1,
		});
		expect(data.transactions.map((row) => row.operationId)).toEqual(["op-2", "op-3"]);
		expect(data.historyTruncated).toBe(1);
		expect(data.cost.transactionsCosted).toBe(2);
	});

	it("reports signed attempts separately from operation outcomes", () => {
		const data = buildReportData(makeResult(), [], null, [makeHistory()]);
		const output = formatReport(data);
		expect(output).toContain("Operations:");
		expect(output).toContain("Signed attempts:");
		expect(output).toContain("Unresolved:");
		expect(data.transactions[0]?.signedAttempts).toBe(1);
		expect(data.transactions[0]?.broadcastInvocationCount).toBe(2);
	});

	it("uses endpoint labels and never includes configured RPC paths or credentials", () => {
		const row = makeHistory();
		const rawUrl = "https://user:password@rpc.example.test/secret-key";
		const attempt = row.entry.attempts[0];
		const injected: ReportTransactionEntry = {
			...row,
			entry: {
				...row.entry,
				attempts: attempt
					? [{ ...attempt, endpoint: { endpointId: "rpc-1", endpointLabel: rawUrl } }]
					: [],
			},
		};
		const data = buildReportData(makeResult(), [], null, [injected]);
		const json = JSON.stringify(data);
		expect(data.transactions[0]?.endpointLabels).toEqual(["rpc.example.test"]);
		expect(json).not.toContain("user:password");
		expect(json).not.toContain("secret-key");
		expect(json).not.toContain("rpcUrl");
	});

	it("formats inclusion and finality latency plus truncated history", () => {
		const data = buildReportData(makeResult(), [], null, [makeHistory()], {
			historyLimit: 1,
			historyTotal: 2,
			historyTruncated: 1,
		});
		const output = formatReport(data);
		expect(output).toContain("Inclusion");
		expect(output).toContain("Finality");
		expect(output).toContain("1 truncated");
	});

	it("includes block histogram and theoretical analysis", () => {
		const result = makeResult();
		const theoretical = analyzeTheoreticalMax(result.chain, percentiles(), 9, 9 * 3600, 9 * 86400);
		const data = buildReportData(
			result,
			[{ blockNumber: 100, timestamp: 1700000000, txCount: 1, txHashes: [hash], gasUsed: 21000n }],
			theoretical,
		);
		const output = formatReport(data);
		expect(output).toContain("Transactions Per Block");
		expect(output).toContain("Theoretical Analysis");
	});
});
