import type { Address } from "viem";
import type {
	FinalReceiptEvent,
	LifecycleEventMap,
	LifecycleObserver,
	TransactionLogEntry,
} from "../lifecycle-events.js";
import type {
	CloseOptions,
	LifecycleState,
	SubmissionRef,
	TransactionRequest,
	WalletIdentity,
} from "../lifecycle-types.js";
import type { CloseResult } from "../public-lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";
import type { ChainCannonPlugin } from "./plugin.js";

export interface SendOptions {
	readonly operationId?: string;
	readonly wallet?: Address;
	readonly signal?: AbortSignal;
	readonly admissionTimeoutMs?: number;
}
export interface WaitOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}
export interface FactoryContext {
	readonly operationId: string;
	readonly wallet: WalletIdentity;
	readonly control: OperationControl;
}
export type TransactionFactory = (
	context: FactoryContext,
) => TransactionRequest | Promise<TransactionRequest>;
export interface SubmitFactoryInput extends SendOptions {
	readonly factory: TransactionFactory;
	readonly runId: string;
}
export interface LifecycleApi {
	use<T>(plugin: ChainCannonPlugin<T>, options?: T): this;
	init(): Promise<void>;
	send(request: TransactionRequest, options?: SendOptions): Promise<SubmissionRef>;
	sendAndWait(
		request: TransactionRequest,
		options?: SendAndWaitOptions,
	): Promise<FinalReceiptEvent>;
	waitForConfirmation(ref: SubmissionRef, options?: WaitOptions): Promise<FinalReceiptEvent>;
	close(options?: CloseOptions): Promise<CloseResult>;
	readonly state: LifecycleState;
	getOperation(operationId: string): TransactionLogEntry | undefined;
	on<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
	off<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
}
export interface SendAndWaitOptions extends SendOptions {
	readonly waitTimeoutMs?: number;
}
/** Protected bench entry point; invokes factory once after admission, before quoting. docs/design/reliability.md §0 A1. */
export interface FactorySubmitter {
	submitFactory(input: SubmitFactoryInput): Promise<SubmissionRef>;
}
