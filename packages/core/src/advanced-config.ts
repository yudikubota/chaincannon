import type {
	AdmissionController,
	AdmissionControllerOptions,
} from "./interfaces/admission-controller.js";
import type { BroadcastEngine, BroadcastEngineOptions } from "./interfaces/broadcast-engine.js";
import type { CancellationFactory } from "./interfaces/cancellation.js";
import type { Clock } from "./interfaces/clock.js";
import type {
	ConfirmationTracker,
	ConfirmationTrackerOptions,
} from "./interfaces/confirmation-tracker.js";
import type { NonceLedger, NonceLedgerOptions } from "./interfaces/nonce-ledger.js";
import type { RpcExecutor, RpcExecutorOptions } from "./interfaces/rpc-executor.js";
import type {
	TransactionPreparer,
	TransactionPreparerOptions,
} from "./interfaces/transaction-preparer.js";
import type { TransactionStore, TransactionStoreOptions } from "./interfaces/transaction-store.js";
import type { ChainCannonConfig } from "./reliability-config.js";

export interface ComponentFactories {
	readonly nonceLedger?: (options: NonceLedgerOptions) => NonceLedger;
	readonly transactionStore?: (options: TransactionStoreOptions) => TransactionStore;
	readonly admission?: (options: AdmissionControllerOptions) => AdmissionController;
	readonly rpc?: (options: RpcExecutorOptions) => RpcExecutor;
	readonly preparer?: (options: TransactionPreparerOptions) => TransactionPreparer;
	readonly broadcaster?: (options: BroadcastEngineOptions) => BroadcastEngine;
	readonly tracker?: (options: ConfirmationTrackerOptions) => ConfirmationTracker;
}

export interface AdvancedChainCannonConfig extends ChainCannonConfig {
	readonly clock?: Clock;
	readonly cancellation?: CancellationFactory;
	readonly components?: ComponentFactories;
}
