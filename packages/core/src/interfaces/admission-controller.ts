import type { WalletIdentity } from "../lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";
import type { Clock } from "./clock.js";

export interface AdmitOperation {
	readonly operationId: string;
	readonly wallet?: WalletIdentity;
	readonly kind: "execution" | "maintenance";
	readonly control: OperationControl;
}
export interface AdmissionLease {
	readonly leaseId: string;
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly kind: "execution" | "maintenance";
	/** Idempotent; quarantine releases active capacity but retains tracked capacity. */
	releaseActive(): void;
	/** Idempotent; releases both capacities after terminal settlement. */
	release(): void;
}
export interface EnterWallet {
	readonly lease: AdmissionLease;
	readonly purpose: "initial" | "repair" | "replacement";
	readonly control: OperationControl;
}
export interface WalletGate {
	readonly wallet: WalletIdentity;
	readonly operationId: string;
	/** Release the gate while retaining this wallet queue position for an outside-gate requote. */
	yieldForQuoteRefresh(): WalletQuoteRefreshTicket;
	release(): void;
}
export interface WalletQuoteRefreshTicket {
	/** Coalesced, single-use promotion after the new quote is ready. */
	reacquire(control: OperationControl): Promise<WalletGate>;
	/** Idempotent; removes the reserved queue position. */
	cancel(): void;
}
export interface WalletPause {
	readonly wallet: WalletIdentity;
	readonly operationId: string;
	/** Distinguishes owners when an operation ID is reused after a definite failure. */
	readonly leaseId: string;
	readonly reason: "quarantine" | "funding" | "nonce-gap" | "nonce-conflict";
}
export interface AdmissionStats {
	readonly active: number;
	readonly tracked: number;
	readonly queued: number;
	readonly maintenance: number;
	readonly walletGates: number;
}
export interface AdmissionControllerOptions {
	readonly clock: Clock;
	readonly executionWallets: readonly WalletIdentity[];
	readonly maintenanceWallets: readonly WalletIdentity[];
	readonly maxInFlight: number;
	readonly maxTrackedOperations: number;
	readonly maxQueuedSubmissions: number;
	readonly maintenanceSlots: number;
}
export interface AdmissionController {
	/** Reserve active + tracked capacity atomically; maintenance uses its own bounded reserve. docs/design/reliability.md §0 A1, §6. */
	admit(input: AdmitOperation): Promise<AdmissionLease>;
	enterWallet(input: EnterWallet): Promise<WalletGate>;
	pause(input: WalletPause): void;
	/** Remove only this operation/reason's pause; other pause owners remain. */
	resume(input: WalletPause): void;
	/** Synchronous admission barrier; reject queued work, retain admitted leases. */
	beginClose(): void;
	stats(): AdmissionStats;
}
