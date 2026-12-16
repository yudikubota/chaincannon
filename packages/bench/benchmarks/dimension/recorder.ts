import { performance } from "node:perf_hooks";
import type { Address, ChainCannonBench, Hash, SanitizedCause } from "@chaincannon/bench";
import type {
	AdvancedFinalReceiptEvent,
	AdvancedSubmissionFailedEvent,
	AdvancedSubmittedEvent,
	AdvancedUnknownSubmissionEvent,
} from "@chaincannon/core/advanced";

export interface MintRecord {
	readonly operationId: string;
	readonly id: bigint;
	readonly wallet: Address;
	readonly nonce: number;
	readonly hash: Hash;
	readonly blockNumber: number;
	readonly gasUsed: bigint;
	readonly effectiveGasPriceWei: bigint;
	readonly endToEndMs?: number;
	readonly reverted: boolean;
}

export interface FailoverEvent {
	readonly atSeconds: number;
	readonly wallet: Address;
	readonly from: string;
	readonly to: string;
}

export interface StallWindow {
	readonly startSeconds: number;
	readonly durationSeconds: number;
}

export interface MaintenanceTotals {
	readonly count: number;
	readonly autoFundCount: number;
	readonly gasCostWei: bigint;
}

const FAILOVER_LOG_LIMIT = 500;
const SAFE_CODE = /^[A-Za-z0-9_:.\-]{1,120}$/;

/** Appends the cause class and diagnostic code only when they are plain identifiers. */
export function safeFailureDetail(kind: string, cause: SanitizedCause | undefined): string {
	if (!cause) return kind;
	const name = SAFE_CODE.test(cause.name) ? cause.name : "UnknownCause";
	const code = cause.code === undefined ? "" : String(cause.code);
	return SAFE_CODE.test(code) ? `${kind} [${name} ${code}]` : `${kind} [${name}]`;
}

/** Observes lifecycle events and keeps only counters, names, and receipt numbers. */
export class RunRecorder {
	readonly ids = new Map<string, bigint>();
	readonly mints = new Map<string, MintRecord>();
	readonly failedOperationIds = new Set<string>();
	readonly unknownOperationIds = new Set<string>();
	readonly failureKinds = new Map<string, number>();
	/** Counts keyed by safeFailureDetail(); static identifiers only, never upstream text. */
	readonly failureDetails = new Map<string, number>();
	readonly submissionsByEndpoint = new Map<string, number>();
	readonly failovers: FailoverEvent[] = [];
	failoverCount = 0;
	private maintenance = { count: 0, autoFundCount: 0, gasCostWei: 0n };
	private readonly endpointByWallet = new Map<Address, string>();
	private startedAt = 0;
	private lastConfirmAt = 0;
	private longestStall: StallWindow = { startSeconds: 0, durationSeconds: 0 };

	constructor(private readonly onGasCost: (gasCostWei: bigint, isMint: boolean) => void) {}

	maintenanceTotals(): MaintenanceTotals {
		return { ...this.maintenance };
	}

	stall(): StallWindow {
		return this.longestStall;
	}

	registerId(operationId: string, id: bigint): void {
		this.ids.set(operationId, id);
	}

	attach(cannon: ChainCannonBench): void {
		this.startedAt = performance.now();
		cannon.on("submitted", (event) => this.handleSubmitted(event));
		cannon.on("confirmed", (event) => this.handleFinal(event, false));
		cannon.on("reverted", (event) => this.handleFinal(event, true));
		cannon.on("submissionFailed", (event) => this.handleFailed(event));
		cannon.on("uncertain", (event) => this.handleUnknown(event));
		cannon.on("dropped", (event) => this.handleUnknown(event));
	}

	private handleSubmitted(event: AdvancedSubmittedEvent): void {
		const endpointId = event.endpoint.endpointId;
		this.submissionsByEndpoint.set(
			endpointId,
			(this.submissionsByEndpoint.get(endpointId) ?? 0) + 1,
		);
		const wallet = event.ref.wallet;
		const previous = this.endpointByWallet.get(wallet);
		this.endpointByWallet.set(wallet, endpointId);
		if (previous === undefined || previous === endpointId) return;
		this.failoverCount++;
		if (this.failovers.length >= FAILOVER_LOG_LIMIT) return;
		const atSeconds = (performance.now() - this.startedAt) / 1000;
		this.failovers.push({ atSeconds, wallet, from: previous, to: endpointId });
	}

	private handleFinal(event: AdvancedFinalReceiptEvent, reverted: boolean): void {
		const receipt = event.finality.receipt;
		const gasCostWei = receipt.gasUsed * receipt.effectiveGasPrice;
		const id = this.ids.get(event.operationId);
		this.unknownOperationIds.delete(event.operationId);
		if (id === undefined) {
			this.recordMaintenance(event.operationId, gasCostWei);
			this.onGasCost(gasCostWei, false);
			return;
		}
		this.mints.set(event.operationId, {
			operationId: event.operationId,
			id,
			wallet: event.ref.wallet,
			nonce: event.ref.nonce,
			hash: event.hash,
			blockNumber: receipt.blockNumber,
			gasUsed: receipt.gasUsed,
			effectiveGasPriceWei: receipt.effectiveGasPrice,
			endToEndMs: event.latency?.endToEndLatencyMs,
			reverted,
		});
		this.trackStall();
		this.onGasCost(gasCostWei, true);
	}

	private recordMaintenance(operationId: string, gasCostWei: bigint): void {
		this.maintenance = {
			count: this.maintenance.count + 1,
			autoFundCount: this.maintenance.autoFundCount + (operationId.startsWith("autoFund:") ? 1 : 0),
			gasCostWei: this.maintenance.gasCostWei + gasCostWei,
		};
	}

	private trackStall(): void {
		const now = performance.now();
		const gapSeconds = this.lastConfirmAt > 0 ? (now - this.lastConfirmAt) / 1000 : 0;
		if (gapSeconds > this.longestStall.durationSeconds)
			this.longestStall = {
				startSeconds: (this.lastConfirmAt - this.startedAt) / 1000,
				durationSeconds: gapSeconds,
			};
		this.lastConfirmAt = now;
	}

	private handleFailed(event: AdvancedSubmissionFailedEvent): void {
		const { failure, entry } = event;
		this.failedOperationIds.add(entry.operationId);
		this.count(`${failure.name}/${failure.stage}/${failure.category}`);
		this.countDetail(`${failure.name}/${failure.stage}/${failure.category}`, sanitizedCause(failure.cause));
	}

	private handleUnknown(event: AdvancedUnknownSubmissionEvent): void {
		const { failure, entry } = event;
		this.unknownOperationIds.add(entry.operationId);
		this.count(`${failure.name}/${failure.reason}`);
		this.countDetail(`${failure.name}/${failure.reason}`, sanitizedCause(failure.cause));
	}

	private countDetail(kind: string, cause: SanitizedCause | undefined): void {
		const key = safeFailureDetail(kind, cause);
		this.failureDetails.set(key, (this.failureDetails.get(key) ?? 0) + 1);
	}

	private count(kind: string): void {
		this.failureKinds.set(kind, (this.failureKinds.get(kind) ?? 0) + 1);
	}
}

/** Error.cause is typed unknown; stored failures carry a SanitizedCause ({ name, message, code? }). */
function sanitizedCause(value: unknown): SanitizedCause | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { name, message, code } = value as Record<string, unknown>;
	if (typeof name !== "string" || typeof message !== "string") return undefined;
	return typeof code === "string" || typeof code === "number" ? { name, message, code } : { name, message };
}
