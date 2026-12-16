import type { AdvancedChainCannonConfig } from "../advanced-config.js";
import { validateConfigInput } from "../config-validation.js";
import { DefaultAdmissionController } from "../defaults/admission-controller.js";
import { DefaultBroadcastEngine } from "../defaults/broadcast-engine.js";
import { DefaultConfirmationTracker } from "../defaults/confirmation-tracker.js";
import { InMemoryNonceLedger } from "../defaults/nonce-ledger.js";
import { DefaultRpcExecutor } from "../defaults/rpc-executor.js";
import { DefaultTransactionPreparer } from "../defaults/transaction-preparer.js";
import { InMemoryTransactionStore } from "../defaults/transaction-store.js";
import * as defaults from "../defaults-constants.js";
import { DEFAULT_STARTUP_POLL_INTERVAL_MS } from "../defaults-constants.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { ConfirmationObservation } from "../interfaces/confirmation-tracker.js";
import { guarded } from "./async-control.js";
import type { Components, Runtime } from "./operation.js";
import { snapshotControlHooks } from "./plugins.js";

export function resolveConfig(input: AdvancedChainCannonConfig) {
	validateConfigInput(input);
	const config = {
		...input,
		wallets: Object.freeze(
			input.wallets.map((signer) =>
				Object.freeze({ address: signer.address, sign: signer.sign.bind(signer) }),
			),
		),
		treasury:
			input.treasury &&
			Object.freeze({
				address: input.treasury.address,
				sign: input.treasury.sign.bind(input.treasury),
			}),
		rpcEndpoints: Object.freeze(
			input.rpcEndpoints.map((endpoint) => Object.freeze({ ...endpoint })),
		),
		components: Object.freeze({ ...input.components }),
		controlHooks: Object.freeze((input.controlHooks ?? []).map(snapshotControlHooks)),
		startupPending: input.startupPending ?? defaults.DEFAULT_STARTUP_PENDING,
		trackingTimeoutMs: input.trackingTimeoutMs ?? defaults.DEFAULT_TRACKING_TIMEOUT_MS,
		waitTimeoutMs: input.waitTimeoutMs ?? defaults.DEFAULT_WAIT_TIMEOUT_MS,
		admissionTimeoutMs: input.admissionTimeoutMs ?? defaults.DEFAULT_ADMISSION_TIMEOUT_MS,
		preparationTimeoutMs: input.preparationTimeoutMs ?? defaults.DEFAULT_PREPARATION_TIMEOUT_MS,
		confirmations: input.confirmations ?? defaults.DEFAULT_CONFIRMATIONS,
		confirmationPollIntervalMs:
			input.confirmationPollIntervalMs ?? defaults.DEFAULT_CONFIRMATION_POLL_INTERVAL_MS,
		maxReceiptConcurrency: input.maxReceiptConcurrency ?? defaults.DEFAULT_MAX_RECEIPT_CONCURRENCY,
		rpcTimeoutMs: input.rpcTimeoutMs ?? defaults.DEFAULT_RPC_TIMEOUT_MS,
		rpcCooldownMs: input.rpcCooldownMs ?? defaults.DEFAULT_RPC_COOLDOWN_MS,
		maxRpcCooldownMs: input.maxRpcCooldownMs ?? defaults.MAX_RPC_COOLDOWN_MS,
		rpcReadMaxAttempts: input.rpcReadMaxAttempts ?? defaults.DEFAULT_RPC_READ_MAX_ATTEMPTS,
		maxInFlight: input.maxInFlight ?? defaults.DEFAULT_MAX_IN_FLIGHT,
		maxTrackedOperations: input.maxTrackedOperations ?? defaults.DEFAULT_MAX_TRACKED_OPERATIONS,
		maxQueuedSubmissions: input.maxQueuedSubmissions ?? defaults.DEFAULT_MAX_QUEUED_SUBMISSIONS,
		maintenanceSlots: input.maintenanceSlots ?? defaults.DEFAULT_MAINTENANCE_SLOTS,
		retentionTtlMs: input.retentionTtlMs ?? defaults.DEFAULT_RETENTION_TTL_MS,
		retentionMaxEntries: input.retentionMaxEntries ?? defaults.DEFAULT_RETENTION_MAX_ENTRIES,
		feeQuoteTtlMs: input.feeQuoteTtlMs ?? defaults.DEFAULT_FEE_QUOTE_TTL_MS,
		gasLimitMultiplierBps: input.gasLimitMultiplierBps ?? defaults.DEFAULT_GAS_LIMIT_MULTIPLIER_BPS,
		broadcastRetry: Object.freeze({
			maxInvocations:
				input.broadcastRetry?.maxInvocations ?? defaults.DEFAULT_BROADCAST_MAX_INVOCATIONS,
			timeoutMs: input.broadcastRetry?.timeoutMs ?? defaults.DEFAULT_BROADCAST_TIMEOUT_MS,
			initialBackoffMs: input.broadcastRetry?.initialBackoffMs ?? defaults.DEFAULT_RETRY_INITIAL_MS,
			maxBackoffMs: input.broadcastRetry?.maxBackoffMs ?? defaults.DEFAULT_RETRY_MAX_MS,
		}),
		replacement: Object.freeze({
			afterMs: input.replacement?.afterMs ?? defaults.DEFAULT_REPLACEMENT_AFTER_MS,
			maxReplacements: input.replacement?.maxReplacements ?? defaults.DEFAULT_MAX_REPLACEMENTS,
			bumpBps: input.replacement?.bumpBps ?? defaults.DEFAULT_REPLACEMENT_BUMP_BPS,
			repairIntervalMs: input.replacement?.repairIntervalMs ?? defaults.DEFAULT_REPAIR_INTERVAL_MS,
			maxFeePerGasWei: input.replacement?.maxFeePerGasWei,
			maxPriorityFeePerGasWei: input.replacement?.maxPriorityFeePerGasWei,
		}),
		estimateCache: Object.freeze({
			enabled: input.estimateCache?.enabled ?? defaults.DEFAULT_ESTIMATE_CACHE_ENABLED,
			ttlMs: input.estimateCache?.ttlMs ?? defaults.DEFAULT_ESTIMATE_CACHE_TTL_MS,
			maxEntries: input.estimateCache?.maxEntries ?? defaults.DEFAULT_ESTIMATE_CACHE_MAX_ENTRIES,
		}),
	};
	return Object.freeze(config);
}
export type ResolvedConfig = ReturnType<typeof resolveConfig>;

export function createComponents(
	base: Omit<Runtime, keyof Components>,
	observe: (event: ConfirmationObservation) => Promise<void>,
	resources: InitializationResources,
): Components {
	const { config, clock } = base;
	const factories = config.components;

	const rpc = (factories.rpc ?? ((options) => new DefaultRpcExecutor(options)))({
		clock,
		endpoints: config.rpcEndpoints,
		requestTimeoutMs: config.rpcTimeoutMs,
		cooldownMs: config.rpcCooldownMs,
		maxCooldownMs: config.maxRpcCooldownMs,
		readMaxAttempts: config.rpcReadMaxAttempts,
		onHealthEvent: (event) =>
			base.observers.report(undefined, "rpc-health", {
				cause: {
					name: "RpcHealthEvent",
					message: `${event.endpointId}${event.cell ? ` ${event.cell}` : ""}: ${event.reason}`,
					code: event.transition,
				},
			}),
	});
	resources.own((control) => rpc.close(control));
	const ledger = (factories.nonceLedger ?? ((options) => new InMemoryNonceLedger(options)))({
		clock,
		rpc,
		startupPollIntervalMs: DEFAULT_STARTUP_POLL_INTERVAL_MS,
	});
	const storeOptions = {
		clock,
		retentionTtlMs: config.retentionTtlMs,
		retentionMaxEntries: config.retentionMaxEntries,
		maxTrackedOperations: config.maxTrackedOperations + config.maintenanceSlots,
	};
	const store =
		factories.transactionStore?.(storeOptions) ?? new InMemoryTransactionStore(storeOptions);
	const wallets = config.wallets.map((signer) => ({
		chainId: config.chainId,
		address: signer.address,
	}));
	const admissionOptions = {
		clock,
		executionWallets: wallets,
		maintenanceWallets: config.treasury
			? [{ chainId: config.chainId, address: config.treasury.address }]
			: [],
		maxInFlight: config.maxInFlight,
		maxTrackedOperations: config.maxTrackedOperations,
		maxQueuedSubmissions: config.maxQueuedSubmissions,
		maintenanceSlots: config.maintenanceSlots,
	};
	const admission =
		factories.admission?.(admissionOptions) ?? new DefaultAdmissionController(admissionOptions);
	const preparer = (factories.preparer ?? ((options) => new DefaultTransactionPreparer(options)))({
		clock,
		rpc,
		gasPolicy: base.plugins.combinedPolicy(),
		replacement: config.replacement,
		estimateCache: config.estimateCache,
		feeQuoteTtlMs: config.feeQuoteTtlMs,
		gasLimitMultiplierBps: config.gasLimitMultiplierBps,
		fallbackPriorityFeePerGasWei: config.fallbackPriorityFeePerGasWei,
	});
	const broadcaster = (factories.broadcaster ?? ((options) => new DefaultBroadcastEngine(options)))(
		{ clock, rpc, retry: config.broadcastRetry },
	);
	const tracker = (factories.tracker ?? ((options) => new DefaultConfirmationTracker(options)))({
		clock,
		rpc,
		confirmations: config.confirmations,
		pollIntervalMs: config.confirmationPollIntervalMs,
		maxReadConcurrency: config.maxReceiptConcurrency,
		readTimeoutMs: config.rpcTimeoutMs,
		onObservation: observe,
		onDiagnostic: ({ error, operationId }) =>
			base.observers.report(error, "confirmation-tracker", { operationId }),
	});
	resources.own((control) => tracker.stop(control));
	return { rpc, ledger, store, admission, preparer, broadcaster, tracker };
}

export class InitializationResources {
	private readonly stops: Array<(control: OperationControl) => Promise<void>> = [];
	own(stop: (control: OperationControl) => Promise<void>): void {
		this.stops.push(stop);
	}
	async rollback(control: OperationControl): Promise<void> {
		for (const stop of this.stops.splice(0).reverse())
			await guarded(
				Promise.resolve().then(() => stop(control)),
				control,
			).catch(() => {});
	}
	clear(): void {
		this.stops.length = 0;
	}
}

export async function initializeWallets(runtime: Runtime): Promise<void> {
	const scope = runtime.cancellation.create({
		parentSignal: runtime.root.signal,
		deadlineMs: runtime.clock.now() + runtime.config.trackingTimeoutMs,
	});
	try {
		const signers = [
			...runtime.config.wallets,
			...(runtime.config.treasury ? [runtime.config.treasury] : []),
		];
		await guarded(
			Promise.all(
				signers.map((signer) =>
					runtime.ledger.initialize({
						wallet: { chainId: runtime.config.chainId, address: signer.address },
						startupPending: runtime.config.startupPending,
						control: scope.control,
					}),
				),
			),
			scope.control,
			"initialization",
		);
	} finally {
		scope.dispose();
	}
}
