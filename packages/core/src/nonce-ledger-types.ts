import type { OperationControl } from "./interfaces/cancellation.js";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	StartupPending,
	UnknownReason,
	WalletIdentity,
} from "./lifecycle-types.js";
import type {
	AttemptInvocation,
	BroadcastEvidence,
	ExposureSummary,
	NonceObservation,
} from "./rpc-types.js";

/** Lowercase address, including chain identity; docs/design/reliability.md §2. */
export type NonceKey = `nonce:${number}:0x${string}`;
export interface NonceReservation extends WalletIdentity {
	readonly reservationId: string;
	readonly operationId: string;
	readonly nonce: number;
}
export type ReservationState = "reserved" | "exposed" | "included" | "quarantined";
export interface ReservationSnapshot {
	readonly reservation: NonceReservation;
	readonly state: ReservationState;
	readonly exposures: readonly ExposureSummary[];
}
export interface WalletNonceSnapshot {
	readonly wallet: WalletIdentity;
	readonly key: NonceKey;
	readonly revision: number;
	readonly initialized: boolean;
	readonly latest: number;
	readonly pending: number;
	readonly nextNonce: number;
	readonly reusableNonces: readonly number[];
	readonly reservations: readonly ReservationSnapshot[];
	readonly paused: boolean;
}
export interface InitializeWallet {
	readonly wallet: WalletIdentity;
	readonly startupPending: StartupPending;
	readonly control: OperationControl;
}
export interface ReserveNonce {
	readonly wallet: WalletIdentity;
	readonly operationId: string;
	readonly control: OperationControl;
}
export interface CommitAttempt {
	readonly reservation: NonceReservation;
	readonly invocation: AttemptInvocation;
}
export interface RecordBroadcastResult {
	readonly reservation: NonceReservation;
	readonly evidence: BroadcastEvidence;
}
export interface ReleaseUnbroadcast {
	readonly reservation: NonceReservation;
	readonly reason: "preparation-failed" | "cancelled" | "definitively-rejected";
}
export interface ReconcileWallet {
	readonly wallet: WalletIdentity;
	readonly observation: NonceObservation;
	readonly observedRevision: number;
}
export type ReconciliationAction =
	| { readonly kind: "repair"; readonly reservation: NonceReservation }
	| { readonly kind: "lookup"; readonly reservation: NonceReservation }
	| { readonly kind: "conflict"; readonly reservation: NonceReservation };
export interface ReconciliationPlan {
	readonly snapshot: WalletNonceSnapshot;
	readonly actions: readonly ReconciliationAction[];
}
export interface IncludeReservation {
	readonly reservation: NonceReservation;
	readonly evidence: InternalInclusionEvidence;
}
export interface SettleReservation {
	readonly reservation: NonceReservation;
	readonly evidence: InternalFinalityEvidence;
}
export interface QuarantineReservation {
	readonly reservation: NonceReservation;
	readonly reason: UnknownReason;
}
export interface ReopenReservation {
	readonly reservation: NonceReservation;
	readonly previousInclusion: InternalInclusionEvidence;
	readonly quarantined: boolean;
}
