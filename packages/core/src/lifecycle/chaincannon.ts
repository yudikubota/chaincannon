import { ConfigurationError } from "../error-config.js";
import type {
	LifecycleApi,
	SendAndWaitOptions,
	SendOptions,
	WaitOptions,
} from "../interfaces/lifecycle-api.js";
import type { ChainCannonPlugin } from "../interfaces/plugin.js";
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
} from "../lifecycle-types.js";
import type { CloseResult } from "../public-lifecycle-types.js";
import type { ChainCannonConfig } from "../reliability-config.js";
import { AdvancedChainCannon } from "./advanced-chaincannon.js";
import { PublicObservers, publicFinalEvent, publicLogEntry } from "./public-events.js";

/** The small public coordinator delegates to an advanced, subclassable engine. */
export class ChainCannon implements LifecycleApi {
	readonly #engine: AdvancedChainCannon;
	readonly #observers: PublicObservers;

	constructor(config: ChainCannonConfig) {
		for (const field of ["clock", "cancellation", "components"]) {
			if (field in config) throw new ConfigurationError({ field, reason: "unsupported" });
		}
		this.#engine = new AdvancedChainCannon(config);
		this.#observers = new PublicObservers(this.#engine);
	}
	get state(): LifecycleState {
		return this.#engine.state;
	}
	use<T>(plugin: ChainCannonPlugin<T>, options?: T): this {
		this.#engine.use(plugin, options);
		return this;
	}
	/**
	 * Call at boot to surface nonce reconciliation before handling sends. The default
	 * `startupPending: "wait"` may wait up to `trackingTimeoutMs` for pending work.
	 */
	init(): Promise<void> {
		return this.#engine.init();
	}
	/**
	 * Call `await init()` at boot; lazy init with default startupPending="wait" can block up to trackingTimeoutMs.
	 * Returns a ref. Active, unresolved, and finalized IDs reject with DuplicateOperationError
	 * (with a ref when signed); definite failures allow same-ID retry after nonce cleanup. Other failures use SubmissionFailedError
	 * (not submitted, original pre-exposure cause), SubmissionUnknownError (ref),
	 * or TransactionRevertedError (mined revert).
	 */
	send(request: TransactionRequest, options?: SendOptions): Promise<SubmissionRef> {
		return this.#engine.send(request, options);
	}
	/** After submission, unresolved waits reject with SubmissionUnknownError (ref); mined reverts use TransactionRevertedError. */
	sendAndWait(
		request: TransactionRequest,
		options?: SendAndWaitOptions,
	): Promise<FinalReceiptEvent> {
		return this.#engine.sendAndWait(request, options).then(publicFinalEvent);
	}
	/** Retained dropped operations remain waitable until a late finality or this wait's deadline. */
	waitForConfirmation(ref: SubmissionRef, options?: WaitOptions): Promise<FinalReceiptEvent> {
		return this.#engine.waitForConfirmation(ref, options).then(publicFinalEvent);
	}
	close(options?: CloseOptions): Promise<CloseResult> {
		const result = this.#engine.close(options);
		void result.then(
			() => this.#observers.clear(),
			() => {},
		);
		return result;
	}
	getOperation(operationId: string): TransactionLogEntry | undefined {
		const entry = this.#engine.getOperation(operationId);
		return entry && publicLogEntry(entry);
	}
	on<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this {
		this.#observers.on(event, observer);
		return this;
	}
	off<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this {
		this.#observers.off(event, observer);
		return this;
	}
}
