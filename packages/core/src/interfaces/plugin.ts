import type { Address } from "viem";
import type {
	FinalReceiptEvent,
	LifecycleEventMap,
	LifecycleObserver,
} from "../lifecycle-events.js";
import type { SubmissionRef, TransactionRequest } from "../lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";
import type { GasPolicy } from "./gas-policy.js";
import type { WaitOptions } from "./lifecycle-api.js";
import type { CloseContext, ControlHooks } from "./lifecycle-hooks.js";

export interface MaintenanceSubmission {
	readonly operationId: string;
	readonly request: TransactionRequest;
	readonly control: OperationControl;
}
export interface PluginContext {
	/** Registration is synchronous and allowed only before initialization. docs/design/reliability.md §6. */
	registerControlHooks(hooks: ControlHooks): () => void;
	registerGasPolicy(policy: GasPolicy): () => void;
	observe<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): () => void;
	/** Dedicated treasury signer/slot, same ledger and reconciliation pipeline. docs/design/reliability.md §6. */
	submitMaintenance(input: MaintenanceSubmission): Promise<SubmissionRef>;
	waitForConfirmation(ref: SubmissionRef, options?: WaitOptions): Promise<FinalReceiptEvent>;
}
export type PluginCleanup = (context: CloseContext) => void | Promise<void>;
export type ChainCannonPlugin<T = unknown> = (
	context: PluginContext,
	options?: T,
) => undefined | PluginCleanup;
export interface PluginRegistration {
	readonly name: string;
	readonly cleanup?: PluginCleanup;
}
export interface AutoFundOptions {
	readonly refundAmountWei: bigint;
	readonly minTopUpWei: bigint;
	readonly destinations?: readonly Address[];
}
