import type { Address, Hash, Hex } from "viem";
import type { OperationControl } from "./interfaces/cancellation.js";
import type { RpcBreakerState, RpcCellClass, RpcCellHealth } from "./interfaces/rpc-health.js";
import type {
	ChainHead,
	EndpointIdentity,
	InternalFinalityEvidence,
	InternalInclusionEvidence,
	InternalSignedAttempt,
	PreparedIntent,
	Receipt,
	SanitizedCause,
	SubmissionRef,
	WalletIdentity,
} from "./lifecycle-types.js";

export interface RpcTransaction {
	readonly hash: Hash;
	readonly chainId: number;
	readonly from: Address;
	readonly nonce: number;
	readonly to: Address;
	readonly input: Hex;
	readonly value: bigint;
	readonly blockHash: Hash | null;
}

export interface RpcBlock extends ChainHead {
	readonly transactions: readonly Hash[];
}

export interface RpcReadMethods {
	eth_chainId: { params: readonly []; result: number };
	eth_getTransactionCount: {
		params: readonly [address: Address, block: "latest" | "pending"];
		result: number;
	};
	eth_getTransactionReceipt: { params: readonly [hash: Hash]; result: Receipt | null };
	eth_getTransactionByHash: { params: readonly [hash: Hash]; result: RpcTransaction | null };
	eth_getBlockByNumber: {
		params: readonly [block: number | "latest"];
		result: RpcBlock | null;
	};
	eth_getBlockReceipts: { params: readonly [block: number]; result: readonly Receipt[] };
	eth_gasPrice: { params: readonly []; result: bigint };
	eth_maxPriorityFeePerGas: { params: readonly []; result: bigint };
	eth_getBalance: { params: readonly [address: Address]; result: bigint };
	eth_estimateGas: {
		params: readonly [transaction: Omit<PreparedIntent, "gas">, block: number | "latest"];
		result: bigint;
	};
}

export type RpcReadMethod = keyof RpcReadMethods;

export interface RpcRouting {
	readonly chainId: number;
	readonly wallet?: Address;
	readonly excludeEndpointIds?: readonly string[];
}

export interface RpcReadInput<M extends RpcReadMethod = RpcReadMethod> {
	readonly method: M;
	readonly params: RpcReadMethods[M]["params"];
	readonly routing: RpcRouting;
	readonly control: OperationControl;
}

export interface RpcReadResult<M extends RpcReadMethod = RpcReadMethod> extends EndpointIdentity {
	readonly value: RpcReadMethods[M]["result"];
	readonly observedAtMs: number;
}

export type RejectionCode =
	| "nonce-too-low"
	| "nonce-too-high"
	| "replacement-underpriced"
	| "gas-underpriced"
	| "intrinsic-gas"
	| "insufficient-funds"
	| "unsupported-method"
	| "invalid-transaction";

export interface RpcRejection {
	readonly code: RejectionCode;
	readonly rpcCode?: number;
	readonly cause: SanitizedCause;
}

export interface AttemptInvocation extends EndpointIdentity {
	readonly hash: Hash;
	readonly invocationId: string;
	readonly invokedAtMs: number;
}

export type BroadcastEvidence = AttemptInvocation &
	(
		| { readonly kind: "accepted"; readonly via: "hash" | "already-known" | "lookup" }
		| { readonly kind: "rejected"; readonly rejection: RpcRejection }
		| { readonly kind: "unknown"; readonly cause: SanitizedCause }
	);

/** One bounded entry per signed hash; uncertainty/acceptance never clear. docs/design/reliability.md §0 A3, §5. */
export interface ExposureSummary {
	readonly hash: Hash;
	readonly invocationCount: number;
	readonly broadcastInvocationCount?: number;
	readonly rejectionCount: number;
	readonly uncertain: boolean;
	readonly accepted: boolean;
	readonly pendingInvocation?: AttemptInvocation;
	readonly lastEvidence?: BroadcastEvidence;
}

export interface RpcSendInput {
	readonly attempt: InternalSignedAttempt;
	readonly routing: RpcRouting;
	readonly control: OperationControl;
	/** Await the coordinator's exposure commit before each invocation; docs/design/reliability.md §3. */
	readonly beforeInvoke: (invocation: AttemptInvocation) => Promise<void>;
	/** Call synchronously just before transport handoff, after local checks; a thrown guard must prevent the call. */
	readonly onInvoked?: (invocation: AttemptInvocation) => void;
}

export interface BroadcastInput {
	readonly ref: SubmissionRef;
	readonly attempt: InternalSignedAttempt;
	readonly family: readonly InternalSignedAttempt[];
	readonly exposures: readonly ExposureSummary[];
	readonly control: OperationControl;
	readonly beforeInvoke: RpcSendInput["beforeInvoke"];
	readonly onInvoked?: RpcSendInput["onInvoked"];
	readonly onEvidence: (evidence: BroadcastEvidence) => Promise<void>;
}

export type BroadcastResult =
	| {
			readonly outcome: "accepted";
			readonly hash: Hash;
			readonly evidence: readonly BroadcastEvidence[];
			readonly inclusion?: InternalInclusionEvidence;
	  }
	| {
			readonly outcome: "definitively-rejected";
			readonly evidence: readonly BroadcastEvidence[];
			readonly rejection: RpcRejection;
	  }
	| {
			readonly outcome: "unknown";
			readonly evidence: readonly BroadcastEvidence[];
			readonly reason:
				| "budget"
				| "nonce-conflict"
				| "cancelled"
				| "underpriced"
				| "predecessor-rejected"
				| "predecessor-accepted";
	  };

export interface NonceObservation extends EndpointIdentity {
	readonly wallet: WalletIdentity;
	readonly latest: number;
	readonly pending: number;
	readonly observedAtMs: number;
}

export interface CanonicalResolution {
	readonly hash: Hash;
	readonly evidence: InternalFinalityEvidence;
}

export interface RpcEndpointOptions {
	readonly endpointId: string;
	readonly url: string;
}

export interface RpcHealthSnapshot extends EndpointIdentity {
	/** `cooldown` when the endpoint breaker is open, the endpoint is parked, or a primary read cell is rate limited. */
	readonly state: "eligible" | "cooldown" | "quarantined";
	readonly retryAtMs?: number;
	/** Consecutive hard (transport-level) failures. */
	readonly failures: number;
	readonly unsupportedMethods: readonly string[];
	readonly breaker?: RpcBreakerState;
	/** Share of light-read routing weight across non-quarantined endpoints, 0-1. */
	readonly weightShare?: number;
	readonly rampFactor?: number;
	readonly cells?: Readonly<Partial<Record<RpcCellClass, RpcCellHealth>>>;
	readonly openCount?: number;
	readonly lastTransitionAtMs?: number;
	readonly pinnedWallets?: number;
}
