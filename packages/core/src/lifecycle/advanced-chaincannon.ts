import type { AdvancedChainCannonConfig } from "../advanced-config.js";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedLifecycleEventMap as LifecycleEventMap,
	AdvancedLifecycleObserver as LifecycleObserver,
	AdvancedTransactionLogEntry as TransactionLogEntry,
} from "../advanced-lifecycle-events.js";
import { DefaultCancellationFactory } from "../defaults/cancellation-factory.js";
import { SystemClock } from "../defaults/system-clock.js";
import { LifecycleStateError } from "../error-classes.js";
import { ConfigurationError } from "../error-config.js";
import type { CancellationFactory } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { ConfirmationObservation } from "../interfaces/confirmation-tracker.js";
import type {
	FactorySubmitter,
	LifecycleApi,
	SendAndWaitOptions,
	SendOptions,
	SubmitFactoryInput,
	WaitOptions,
} from "../interfaces/lifecycle-api.js";
import type { ChainCannonPlugin, PluginContext } from "../interfaces/plugin.js";
import type {
	CloseOptions,
	LifecycleState,
	SubmissionRef,
	TransactionRequest,
} from "../lifecycle-types.js";
import type { CloseResult } from "../public-lifecycle-types.js";
import { AdvancedHooks } from "./advanced-hooks.js";
import { buildRuntime, rollbackInitialization } from "./advanced-initialize.js";
import { normalizeSendFailure, normalizeWaitFailure } from "./api-errors.js";
import {
	operationIdFor,
	validateCloseOptions,
	validateSendAndWaitOptions,
	validateSendOptions,
	validateWaitOptions,
} from "./api-options.js";
import { ConfirmationWaits } from "./confirmation-waits.js";
import { logEntry, ObserverHub } from "./observers.js";
import type { Runtime } from "./operation.js";
import { assertOperationIdAvailable } from "./operation-ids.js";
import { PluginRegistry } from "./plugins.js";
import { publicFinalEvent, publicObserver } from "./public-events.js";
import { maintenanceLoop } from "./repair.js";
import { notSubmitted, startOperation } from "./send-pipeline.js";
import { applyObservation } from "./settle-chain.js";
import type { ResolvedConfig } from "./setup.js";
import { InitializationResources, initializeWallets, resolveConfig } from "./setup.js";
import { shutdown } from "./shutdown.js";
export class AdvancedChainCannon extends AdvancedHooks implements LifecycleApi, FactorySubmitter {
	readonly #resources = new InitializationResources();
	readonly #config: ResolvedConfig;
	readonly #clock: Clock;
	readonly #cancellation: CancellationFactory;
	readonly #observers: ObserverHub;
	readonly #plugins: PluginRegistry;
	#currentState: LifecycleState = "new";
	#initPromise?: Promise<void>;
	#closePromise?: Promise<CloseResult>;
	#runtime?: Runtime;
	#waits?: ConfirmationWaits;
	#loop?: Promise<void>;
	constructor(config: AdvancedChainCannonConfig) {
		super();
		this.#config = resolveConfig(config);
		this.#clock = config.clock ?? new SystemClock();
		this.#cancellation =
			config.cancellation ?? new DefaultCancellationFactory({ clock: this.#clock });
		this.#observers = new ObserverHub(config.diagnostic);
		this.#plugins = new PluginRegistry(this.#config.controlHooks, this.#config.gasPolicy);
	}
	get state(): LifecycleState {
		return this.#currentState;
	}
	use<T>(plugin: ChainCannonPlugin<T>, options?: T): this {
		this.#plugins.use(plugin, this.pluginContext(), options);
		return this;
	}
	on<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this {
		this.#observers.on(event, observer);
		return this;
	}
	off<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this {
		this.#observers.off(event, observer);
		return this;
	}
	init(): Promise<void> {
		if (this.#currentState === "open") return this.#initPromise ?? Promise.resolve();
		if (this.#currentState === "closing" || this.#currentState === "closed")
			return Promise.reject(new LifecycleStateError({ state: this.#currentState, action: "init" }));
		if (this.#initPromise) return this.#initPromise;
		this.#currentState = "initializing";
		this.#plugins.frozen = true;
		this.#initPromise = this.initialize().catch(async (error) => {
			await this.unwindInit();
			if (this.#currentState === "initializing") this.#currentState = "new";
			this.#initPromise = undefined;
			throw error;
		});
		return this.#initPromise;
	}
	async send(request: TransactionRequest, options: SendOptions = {}): Promise<SubmissionRef> {
		const operationId = operationIdFor(options);
		try {
			assertOperationIdAvailable(this.#runtime, operationId);
			validateSendOptions(options);
			await this.ready(operationId);
			return await startOperation({
				runtime: this.requiredRuntime(),
				factory: () => request,
				options: { ...options, operationId },
				kind: "execution",
			});
		} catch (error) {
			normalizeSendFailure(error, operationId);
		}
	}
	async submitFactory(input: SubmitFactoryInput): Promise<SubmissionRef> {
		const operationId = operationIdFor(input);
		try {
			assertOperationIdAvailable(this.#runtime, operationId);
			validateSendOptions(input);
			if (typeof input.factory !== "function" || typeof input.runId !== "string")
				throw new ConfigurationError({ field: "submitFactory", reason: "invalid" });
			await this.ready(operationId);
			return await startOperation({
				runtime: this.requiredRuntime(),
				factory: input.factory,
				options: { ...input, operationId },
				runId: input.runId,
				kind: "execution",
			});
		} catch (error) {
			normalizeSendFailure(error, operationId);
		}
	}
	async sendAndWait(
		request: TransactionRequest,
		options: SendAndWaitOptions = {},
	): Promise<FinalReceiptEvent> {
		const operationId = operationIdFor(options);
		try {
			assertOperationIdAvailable(this.#runtime, operationId);
			validateSendAndWaitOptions(options);
		} catch (error) {
			normalizeSendFailure(error, operationId);
		}
		const ref = await this.send(request, { ...options, operationId });
		try {
			return await this.waitForConfirmation(ref, {
				timeoutMs: options.waitTimeoutMs,
				signal: options.signal,
			});
		} catch (error) {
			normalizeWaitFailure(error, ref);
		}
	}
	async waitForConfirmation(
		ref: SubmissionRef,
		options: WaitOptions = {},
	): Promise<FinalReceiptEvent> {
		validateWaitOptions(options);
		if (this.#currentState === "new" || this.#currentState === "initializing") await this.init();
		if (!this.#waits) throw new LifecycleStateError({ state: this.state, action: "track" });
		return this.#waits.wait(ref, options);
	}
	getOperation(operationId: string): TransactionLogEntry | undefined {
		const runtime = this.#runtime;
		const record = runtime?.store.get({ operationId });
		return runtime && record && logEntry(record, runtime.timeAnchor);
	}
	close(options: CloseOptions = {}): Promise<CloseResult> {
		try {
			validateCloseOptions(options);
		} catch (error) {
			return Promise.reject(error);
		}
		if (this.#closePromise) return this.#closePromise;
		this.#currentState = "closing";
		this.#plugins.frozen = true;
		if (this.#runtime) {
			this.#runtime.closing = true;
			this.#runtime.admission.beginClose();
		}
		this.#closePromise = shutdown({
			runtime: this.#runtime,
			waits: this.#waits,
			clock: this.#clock,
			cancellation: this.#cancellation,
			plugins: this.#plugins,
			options,
			loop: this.#loop,
			onClosing: (context) => this.onClosing(context),
		}).finally(() => {
			this.#currentState = "closed";
			this.#observers.clear();
			this.#resources.clear();
		});
		return this.#closePromise;
	}
	private async ready(operationId = "unadmitted"): Promise<void> {
		if (this.#currentState === "closing" || this.#currentState === "closed")
			throw notSubmitted(operationId);
		await this.init();
		if (this.#currentState !== "open") throw notSubmitted(operationId);
	}
	private requiredRuntime(): Runtime {
		if (!this.#runtime) throw new LifecycleStateError({ state: this.state, action: "send" });
		return this.#runtime;
	}
	private async initialize(): Promise<void> {
		const runtime = buildRuntime({
			config: this.#config,
			clock: this.#clock,
			cancellation: this.#cancellation,
			plugins: this.#plugins,
			observers: this.#observers,
			hooks: this.lifecycleHooks(),
			resources: this.#resources,
			observe: (event) => this.observe(event),
		});
		this.#runtime = runtime;
		this.#waits = new ConfirmationWaits(runtime);
		runtime.waits = this.#waits;
		await initializeWallets(runtime);
		if (this.#currentState !== "initializing" || runtime.sealed)
			throw new LifecycleStateError({ state: this.state, action: "init" });
		runtime.tracker.start();
		this.#currentState = "open";
		this.#loop = maintenanceLoop(runtime);
	}
	private async unwindInit(): Promise<void> {
		const runtime = this.#runtime;
		if (runtime?.closing || runtime?.sealed) return;
		await rollbackInitialization({
			runtime,
			clock: this.#clock,
			cancellation: this.#cancellation,
			config: this.#config,
			resources: this.#resources,
		});
		this.#runtime = undefined;
		this.#waits = undefined;
	}
	private observe(event: ConfirmationObservation): Promise<void> {
		if (this.#waits?.handles(event.operationId)) return this.#waits.observe(event);
		return this.#runtime ? applyObservation(this.#runtime, event) : Promise.resolve();
	}
	private pluginContext(): PluginContext {
		return {
			registerControlHooks: (hooks) => this.#plugins.registerHook(hooks),
			registerGasPolicy: (policy) => this.#plugins.registerPolicy(policy),
			observe: (event, observer) => {
				const wrapped = publicObserver(event, observer);
				this.on(event, wrapped);
				return () => this.off(event, wrapped);
			},
			waitForConfirmation: (ref, options) =>
				this.waitForConfirmation(ref, options).then(publicFinalEvent),
			submitMaintenance: async (input) => {
				await this.ready(input.operationId);
				return startOperation({
					runtime: this.requiredRuntime(),
					factory: () => input.request,
					options: { operationId: input.operationId, signal: input.control.signal },
					kind: "maintenance",
				});
			},
		};
	}
}
