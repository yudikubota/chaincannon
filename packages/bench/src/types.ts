import type { FailureCategory, TransactionRequest, WalletIdentity } from "@chaincannon/core";
import type {
	AdvancedChainCannonConfig as ChainCannonConfig,
	OperationControl,
} from "@chaincannon/core/advanced";

export const DEFAULT_BENCH_HISTORY_LIMIT = 10_000;

export interface Percentiles {
	min: number;
	p50: number;
	p95: number;
	p99: number;
	max: number;
	avg: number;
	count: number;
}

export type ErrorBreakdown = Partial<Record<FailureCategory, number>>;

export interface PhaseConfig {
	duration: number;
	rate: number;
	rampTo?: number;
	name?: string;
}

export interface ChainCannonBenchConfig extends ChainCannonConfig {
	bailout?: number;
	progressInterval?: number;
	reportPath?: string;
	historyLimit?: number;
	/** Called when a retained operation changes outcome. */
	historySink?: (entry: import("./report.js").ReportTransactionEntry) => void | Promise<void>;
}

export interface BenchFactoryContext {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly control: OperationControl;
	readonly iterationIndex: number;
}

export type TransactionFactory = (
	context: BenchFactoryContext,
) => TransactionRequest | Promise<TransactionRequest>;

export interface FireOptions {
	transaction: TransactionFactory;
	rate?: number;
	duration?: number;
	amount?: number;
	phases?: PhaseConfig[];
}

export interface ProgressSnapshot {
	elapsed: number;
	currentPhase: number;
	currentPhaseName?: string;
	targetRate: number;
	operations: number;
	submitted: number;
	confirmed: number;
	inFlight: number;
	inFlightPeak: number;
	failed: number;
	reverted: number;
	dropped: number;
	unresolved: number;
	currentTps: number;
	submissionLatency: Percentiles;
	inclusionLatency: Percentiles;
	finalityLatency: Percentiles;
	endToEndLatency: Percentiles;
	gasUsed: Percentiles;
	errors: ErrorBreakdown;
}

export interface ResultSummary {
	totalOperations: number;
	totalSubmitted: number;
	totalConfirmed: number;
	totalReverted: number;
	totalFailed: number;
	totalDropped: number;
	totalUnresolved: number;
	/** Number of distinct signed transaction hashes, not RPC invocation count. */
	totalSignedAttempts: number;
	submissionTps: number;
	settlementTps: number;
	endToEndTps: number;
	theoreticalTps: number;
	efficiency: number;
	submissionLatency: Percentiles;
	inclusionLatency: Percentiles;
	finalityLatency: Percentiles;
	endToEndLatency: Percentiles;
	gasUsed: Percentiles;
	gasPrice: Percentiles;
	errors: ErrorBreakdown;
	walletsUsed: number;
}

export interface PhaseResult {
	phaseIndex: number;
	phaseName?: string;
	duration: number;
	targetRate: number;
	actualRate: number;
	submitted: number;
	confirmed: number;
	failed: number;
	submissionLatency: Percentiles;
	endToEndLatency: Percentiles;
	inFlightPeak: number;
	inFlightAtEnd: number;
	overshoot: boolean;
}

export interface ChainInfo {
	chainId: number;
	blockGasLimit: bigint;
	blockTime: number;
	gasPrice: bigint;
}

export interface Result {
	summary: ResultSummary;
	phases: PhaseResult[];
	chain: ChainInfo;
	startedAt: number;
	endedAt: number;
	duration: number;
	activeDuration: number;
	sendingDuration: number;
}

export interface ChainCannonBenchEvents {
	progress: (snapshot: ProgressSnapshot) => void;
}
