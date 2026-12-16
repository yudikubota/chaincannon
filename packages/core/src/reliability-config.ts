import type { BroadcastRetryOptions } from "./interfaces/broadcast-engine.js";
import type { GasPolicy } from "./interfaces/gas-policy.js";
import type { ControlHooks } from "./interfaces/lifecycle-hooks.js";
import type {
	EstimateCacheOptions,
	ReplacementOptions,
	WalletSigner,
} from "./interfaces/transaction-preparer.js";
import type { DiagnosticEvent } from "./lifecycle-events.js";
import type { StartupPending } from "./lifecycle-types.js";
import type { RpcEndpointOptions } from "./rpc-types.js";

/** Copied and frozen at construction; no mutable component setters. docs/design/reliability.md §6, §8. */
export interface ChainCannonConfig {
	readonly chainId: number;
	readonly wallets: readonly WalletSigner[];
	readonly treasury?: WalletSigner;
	readonly rpcEndpoints: readonly RpcEndpointOptions[];
	readonly startupPending?: StartupPending;
	readonly trackingTimeoutMs?: number;
	readonly waitTimeoutMs?: number;
	readonly admissionTimeoutMs?: number;
	readonly preparationTimeoutMs?: number;
	readonly confirmations?: number;
	readonly confirmationPollIntervalMs?: number;
	readonly maxReceiptConcurrency?: number;
	readonly rpcTimeoutMs?: number;
	readonly rpcCooldownMs?: number;
	readonly maxRpcCooldownMs?: number;
	readonly rpcReadMaxAttempts?: number;
	readonly maxInFlight?: number;
	readonly maxTrackedOperations?: number;
	readonly maxQueuedSubmissions?: number;
	readonly maintenanceSlots?: number;
	readonly retentionTtlMs?: number;
	readonly retentionMaxEntries?: number;
	readonly feeQuoteTtlMs?: number;
	readonly gasLimitMultiplierBps?: bigint;
	readonly fallbackPriorityFeePerGasWei?: bigint;
	readonly broadcastRetry?: Partial<BroadcastRetryOptions>;
	readonly replacement?: Partial<ReplacementOptions>;
	readonly estimateCache?: Partial<EstimateCacheOptions>;
	readonly gasPolicy?: GasPolicy;
	readonly controlHooks?: readonly ControlHooks[];
	readonly diagnostic?: (event: DiagnosticEvent) => void | Promise<void>;
}
