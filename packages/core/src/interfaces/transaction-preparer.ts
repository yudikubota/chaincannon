import type { Hex } from "viem";
import type {
	InternalSignedAttempt,
	PreparedTransaction,
	QuotedTransaction,
	TransactionRequest,
	WalletIdentity,
} from "../lifecycle-types.js";
import type { NonceReservation } from "../nonce-ledger-types.js";
import type { ExposureSummary } from "../rpc-types.js";
import type { OperationControl } from "./cancellation.js";
import type { Clock } from "./clock.js";
import type { GasPolicy } from "./gas-policy.js";
import type { RpcExecutor } from "./rpc-executor.js";

export interface WalletSigner {
	readonly address: WalletIdentity["address"];
	sign(input: SignTransactionInput): Promise<Hex>;
}

export interface SignTransactionInput {
	readonly transaction: PreparedTransaction;
	readonly control: OperationControl;
}

export interface QuoteInput {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly request: TransactionRequest;
	readonly control: OperationControl;
	readonly replacement?: ReplacementContext;
}

export interface ReplacementContext {
	readonly family: readonly InternalSignedAttempt[];
	readonly exposures: readonly ExposureSummary[];
	readonly replacementsCreated: number;
}

export interface PrepareInput {
	readonly quoted: QuotedTransaction;
	readonly reservation: NonceReservation;
	readonly signer: WalletSigner;
	readonly control: OperationControl;
}

export interface PrepareReplacementInput extends PrepareInput, ReplacementContext {
	/** Cumulative distinct replacements; never reset by quarantine repair. docs/design/reliability.md §0 A3. */
	readonly replacementsCreated: number;
}

export interface ReplacementOptions {
	readonly afterMs: number;
	readonly maxReplacements: number;
	readonly bumpBps: bigint;
	readonly maxFeePerGasWei?: bigint;
	readonly maxPriorityFeePerGasWei?: bigint;
	readonly repairIntervalMs: number;
}

export interface EstimateCacheOptions {
	readonly enabled: boolean;
	readonly ttlMs: number;
	readonly maxEntries: number;
}

export interface TransactionPreparerOptions {
	readonly clock: Clock;
	readonly rpc: RpcExecutor;
	readonly gasPolicy?: GasPolicy;
	readonly replacement: ReplacementOptions;
	readonly estimateCache: EstimateCacheOptions;
	readonly feeQuoteTtlMs: number;
	readonly gasLimitMultiplierBps: bigint;
	readonly fallbackPriorityFeePerGasWei?: bigint;
}

export interface TransactionPreparer {
	/** Quote/estimate/defer outside the nonce gate; docs/design/reliability.md §0 A1. */
	quote(input: QuoteInput): Promise<QuotedTransaction>;
	/** Expired quotes fail without waiting or RPC requoting under the gate. */
	prepare(input: PrepareInput): Promise<InternalSignedAttempt>;
	prepareReplacement(input: PrepareReplacementInput): Promise<InternalSignedAttempt>;
	/** Drop cached fee quotes after an underpriced rejection so the next quote is fresh. */
	invalidateFees(chainId: number): void;
}
