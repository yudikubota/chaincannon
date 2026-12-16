# API

Reference for `@chaincannon/core` 0.1. Concepts and defaults are in [GUIDE.md](GUIDE.md). Type definitions linked below are the source of truth.

## Entry points

| Import | Stability | Contents |
|---|---|---|
| `@chaincannon/core` | Semver | `ChainCannon`, `createEoaSigner`, `autoFund`, `maxGas`, error classes, and public types |
| `@chaincannon/core/plugins` | Semver | `autoFund`, `maxGas`, `AutoFundOptions`, `MaxGasOptions`. Same runtime values as the root. |
| `@chaincannon/core/advanced` | **Experimental.** Exempt from semver during 0.x. | Component interfaces and default implementations, `AdvancedChainCannon` with protected hooks. See [Advanced subpath](#advanced-subpath). |

Within one module format, the root, `/plugins` and `/advanced` entry points share runtime values, so `instanceof` checks on error classes work across them. The ESM and CommonJS builds have separate classes, so load the package one way in a given app (all `import` or all `require`). For TypeScript, use `moduleResolution` `node16`, `nodenext` or `bundler` so the subpath exports resolve.

## `ChainCannon`

Source: [`lifecycle/chaincannon.ts`](../packages/core/src/lifecycle/chaincannon.ts)

```ts
class ChainCannon {
  constructor(config: ChainCannonConfig);
  readonly state: LifecycleState; // "new" | "initializing" | "open" | "closing" | "closed"
  use<T>(plugin: ChainCannonPlugin<T>, options?: T): this;
  init(): Promise<void>;
  send(request: TransactionRequest, options?: SendOptions): Promise<SubmissionRef>;
  sendAndWait(request: TransactionRequest, options?: SendAndWaitOptions): Promise<FinalReceiptEvent>;
  waitForConfirmation(ref: SubmissionRef, options?: WaitOptions): Promise<FinalReceiptEvent>;
  close(options?: CloseOptions): Promise<CloseResult>;
  getOperation(operationId: string): TransactionLogEntry | undefined;
  on<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
  off<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): this;
}
```

| Member | Resolves / returns | Rejects / throws |
|---|---|---|
| `constructor` | Instance. Copies and freezes the config. | `ConfigurationError` |
| `use` | `this`. Registers a plugin. | `ConfigurationFrozenError` after `init()` starts; plugin-specific `ConfigurationError` |
| `init` | When every wallet's nonce state is reconciled and tracking has started. Idempotent; concurrent calls share one promise. Call it at boot. | `UnreconciledWalletError`; `LifecycleStateError` after `close()`; RPC errors. A failed `init()` returns to `"new"` and can be retried. |
| `send` | `SubmissionRef` once an RPC accepted the first attempt. Initializes lazily if needed. | Only `SubmissionFailedError`, `SubmissionUnknownError`, or `DuplicateOperationError` |
| `sendAndWait` | `FinalReceiptEvent` with `status: 1` at the configured depth | Only `SubmissionFailedError`, `SubmissionUnknownError`, `TransactionRevertedError`, or `DuplicateOperationError` |
| `waitForConfirmation` | `FinalReceiptEvent` with `status: 1`. Quarantined operations remain pending until late settlement or the caller deadline. For a ref this instance does not hold, does a read-only receipt lookup. | `TransactionRevertedError`; `SubmissionUnknownError` (timeout, cancellation, shutdown); `SubmissionFailedError` only from the retained operation whose own hashes include the ref's, when it failed before broadcast or every broadcast invocation was definitively rejected; `InvalidTransactionError` reason `"superseded"` when the retained operation for that ID holds none of the ref's hashes (the ID was reused), or reason `"mismatch"` for a ref that shares a hash but conflicts on chain, wallet, or nonce; `ConfigurationError` for invalid options; `TrackedCapacityError` when lookups exceed `maxTrackedOperations` |
| `close` | `CloseResult`. Concurrent calls share one result. | `ConfigurationError` for invalid options only |
| `getOperation` | Snapshot of the operation, or `undefined` if unknown or evicted after `retentionTtlMs` | Never |
| `on` / `off` | `this` | Never. Observer failures go to `diagnostic`. |

## Inputs

Source: [`lifecycle-types.ts`](../packages/core/src/lifecycle-types.ts), [`interfaces/lifecycle-api.ts`](../packages/core/src/interfaces/lifecycle-api.ts)

```ts
interface TransactionRequest {
  to: Address;
  value?: bigint; // default 0n
  data?: Hex; // default "0x"
  gas?: bigint; // omit to estimate
  fees?: FeeSpec; // omit for automatic fees
}
type FeeSpec =
  | { type: "auto" }
  | { type: "legacy"; gasPrice: bigint }
  | { type: "eip1559"; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

interface SendOptions {
  operationId?: string; // your idempotency key while retained; must not start with "lookup:"
  wallet?: Address; // pin to one configured wallet
  signal?: AbortSignal; // abort before broadcast = not submitted; after = unknown
  admissionTimeoutMs?: number;
}
interface SendAndWaitOptions extends SendOptions { waitTimeoutMs?: number }
interface WaitOptions { signal?: AbortSignal; timeoutMs?: number }
interface CloseOptions { mode?: "drain" | "cancel"; timeoutMs?: number } // defaults: "drain", 60000
```

Supplying `nonce` or `chainId` in a request is rejected; both are managed internally. Configuration options are listed in the [Guide](GUIDE.md#configuration-reference); the type is [`ChainCannonConfig`](../packages/core/src/reliability-config.ts).

## Results

Source: [`lifecycle-types.ts`](../packages/core/src/lifecycle-types.ts), [`lifecycle-events.ts`](../packages/core/src/lifecycle-events.ts)

```ts
interface SubmissionRef {
  operationId: string;
  chainId: number;
  wallet: Address;
  nonce: number;
  hashes: readonly Hash[]; // every signed attempt so far, oldest first
}

interface FinalReceiptEvent {
  operationId: string;
  ref: SubmissionRef;
  hash: Hash; // the attempt that executed; may be a fee-bump replacement
  late: boolean; // settled after quarantine
  revision: number | null; // null for read-only lookups
  finality: FinalityEvidence; // receipt, block timestamp, confirmations, canonical block hash, endpoint
  latency: FinalReceiptLatency | null; // submission, inclusion, finality, end-to-end ms; null for lookups
}

interface CloseResult {
  complete: boolean;
  unresolved: readonly RecoveryRecord[]; // { ref, intent, attempts, state }
  cleanupErrors: readonly CleanupFailure[]; // { component, cause }
}
```

`finality.receipt` is a [`Receipt`](../packages/core/src/lifecycle-types.ts): `transactionHash`, `blockNumber`, `blockHash`, `status` (`0 | 1`), `gasUsed`, `effectiveGasPrice`. While an operation is unresolved, `TransactionLogEntry` (from `getOperation`) holds the phase, attempts with their fees and states, `broadcastInvocationCount`, and timings. After finality or definite failure, `attempts` is empty and `broadcastInvocationCount` is zero; the phase, any signed reference, and timings remain available while the result is retained. It never contains signed bytes. `RecoveryRecord.attempts` does contain signed bytes, so treat checkpoints and close manifests as sensitive.

## Public time metadata and extension types

Logs expose `createdAtEpochMs`, `updatedAtEpochMs`, and optional `firstBroadcastAtEpochMs`. Attempt metadata uses `createdAtEpochMs`; inclusion/finality evidence uses `observedAtEpochMs`; timing metadata uses epoch-suffixed names. These are UNIX milliseconds suitable for persistence. Operation timestamps (`updatedAtEpochMs`, `firstBroadcastAtEpochMs`, `timing.*`) are wall-clock readings from the lifecycle clock taken when recorded; attempt and evidence times are projected from monotonic readings through one anchor taken at `init()`. Latencies remain monotonic durations in milliseconds, even when the wall clock changes. Root log/event types and public plugin observers do not expose `runId`; advanced hooks and logs carry it for bench attribution.

`QuoteExpiredError.details` uses `expiresAtEpochMs` and `observedAtEpochMs`.

`OperationControl.deadlineMs` is an execution deadline on the monotonic clock, not an epoch timestamp. Compare it with `performance.now()` or the injected advanced `Clock.now()`, never `Date.now()`. `DeadlineExceededError.details.deadlineMs` reports the same monotonic execution deadline. Internal quote, ledger, and tracker protocols retain their monotonic deadlines through `/advanced`.

Root exports the types needed to implement public extensions, including `LifecycleApi`, `ControlHooks`, `BroadcastCheckpoint`, `BeforeSignInput`, `FundingRequest`, `FundingDecision`, `CloseContext`, `PluginCleanup`, `MaintenanceSubmission`, `OperationControl`, `PreparedTransaction`, and their named dependencies. Component replacement and raw store/RPC protocols belong to `/advanced`.

## Signers

```ts
function createEoaSigner(privateKey: string): WalletSigner; // with or without 0x; throws ConfigurationError

interface WalletSigner {
  readonly address: Address;
  sign(input: { transaction: PreparedTransaction; control: OperationControl }): Promise<Hex>;
}
```

A custom signer (KMS, HSM) returns the serialized signed transaction for exactly the `transaction` it receives: chain ID, nonce, `to`, `value`, `data`, gas, and fees (`legacy` or `eip1559`). ChainCannon decodes the result and rejects it if the sender or any field differs. Honor `control.signal` to support cancellation. Signers never expose key material. Source: [`interfaces/transaction-preparer.ts`](../packages/core/src/interfaces/transaction-preparer.ts).

```ts
const kmsSigner: WalletSigner = {
  address: "0x...",
  async sign({ transaction, control }) {
    return kms.signEvmTransaction(transaction, { signal: control.signal }); // your client
  },
};
```

## Control hooks

Passed as `controlHooks` in the config, or registered by plugins with `registerControlHooks`. All hooks are awaited and receive an `OperationControl` (`{ signal, deadlineMs }`); a rejection fails that step. Source: [`interfaces/lifecycle-hooks.ts`](../packages/core/src/interfaces/lifecycle-hooks.ts).

| Hook | Runs | Notes |
|---|---|---|
| `beforeSign({ operationId, wallet, request, control })` → `Promise<TransactionRequest>` | Once per operation, before quoting | May rewrite the request; may not add `nonce` or `chainId`. Not rerun for fee bumps. |
| `beforeBroadcast({ record, control })` → `Promise<void>` | Before every signed attempt is first broadcast, including fee bumps | `record` is a `RecoveryRecord` with the full `ref`. Runs inside the wallet gate. Throwing prevents that attempt's broadcast. |
| `onFundingRequired({ operationId, wallet, requiredBalanceWei, control })` → `Promise<FundingDecision>` | After an RPC rejects an attempt for insufficient funds | Used by `autoFund`. Return `funded`, `reject`, or `unknown`. |

## Events

`LifecycleEventMap` keys and payloads: `submitted` (`SubmittedEvent`), `included` (`IncludedEvent`), `confirmed` and `reverted` (`FinalReceiptEvent`), `replaced` (`ReplacementEvent`), `submissionFailed` (`SubmissionFailedEvent`), `uncertain` and `dropped` (`UnknownSubmissionEvent`), `diagnostic` (`DiagnosticEvent`). A blocked fee bump emits `diagnostic` with its `operationId` and `reason: "replacement-limit"` or `"absolute-cap"`. A rejected later attempt with an accepted predecessor emits `reason: "predecessor-rejected"` and keeps the earlier family tracked; a later broadcast that stays unresolved (RPC outage, timeout) after an accepted attempt emits `reason: "predecessor-accepted"` instead of quarantining. An `unknown` funding ref that does not settle within `trackingTimeoutMs` emits `reason: "funding-unknown-expired"` as its pause lifts; a lookup error (for example `TrackedCapacityError`) lifts it with `reason: "funding-watch-failed"` and a cause holding only the error name and code. Contained tracker-observation errors also reach `diagnostic`. When each fires: [GUIDE.md#events](GUIDE.md#events). Source: [`lifecycle-events.ts`](../packages/core/src/lifecycle-events.ts).

## Errors

Every error extends `ReliabilityError` (`extends Error`) with `name`, `code`, `category`, and `cause`. Stored records and event payloads carry sanitized causes `{ name, message, code? }`; a `SubmissionFailedError` thrown to the caller keeps the original error as `cause`. Source: [`error-classes.ts`](../packages/core/src/error-classes.ts).

### Outcome errors (what `send` / `sendAndWait` reject with)

| Class | `code` | Key fields | Meaning |
|---|---|---|---|
| `SubmissionFailedError` | `SUBMISSION_FAILED` | `outcome: "not-submitted"`, `operationId`, `stage`, `category`, `ref?`, `cause` | Definitely not sent. Safe to retry. |
| `SubmissionUnknownError` | `SUBMISSION_UNKNOWN` | `outcome: "unknown"`, `ref`, `reason` | Possibly sent. Reconcile `ref`; never re-send as new. |
| `TransactionRevertedError` | `TRANSACTION_REVERTED` | `outcome: "reverted"`, `ref`, `finality` | Mined and reverted at depth. Nonce consumed. |
| `DuplicateOperationError` | `DUPLICATE_OPERATION` | `details.operationId`, `ref?` | Earlier operation is active, unresolved, or finalized. Thrown directly; never means safe to retry as a new operation. |

`stage` is one of `admission`, `preparation`, `signing`, `checkpoint`, `rejection`. `reason` is one of `broadcast-budget`, `tracking-deadline`, `nonce-conflict`, `shutdown`, `cancelled`, `wait-timeout`, `tracking-error`. See [Troubleshooting](GUIDE.md#troubleshooting).

A duplicate error carries the existing signed `SubmissionRef` when available. Before the original operation signs, `ref` is absent. After a definite failure has completed nonce cleanup, sending with the same ID replaces its retained failure record. While nonce cleanup or a funding decision for the earlier attempt is outstanding, the ID remains protected; retry later. A retained failed/rejected reference can make `waitForConfirmation` reject with `SubmissionFailedError`, which is evidence that a retry is safe. Keep its durable row and retry only the same ID or inspect `getOperation`; `DuplicateOperationError` itself provides no evidence that a new operation is safe.

### Other errors

Thrown directly by the listed methods, or found as `SubmissionFailedError.cause`.

| Class | `code` | Where you see it |
|---|---|---|
| `ConfigurationError` | `CONFIGURATION_INVALID` | Constructor, `use()`, `createEoaSigner`, invalid method options. `details: { field, reason }`. |
| `ConfigurationFrozenError` | `CONFIGURATION_FROZEN` | `use()` or policy/hook registration after `init()` |
| `LifecycleStateError` | `LIFECYCLE_STATE` | `init()` after `close()`. `details: { state, action }`. |
| `UnreconciledWalletError` | `UNRECONCILED_WALLET` | `init()`: a wallet still has pending transactions from another owner. `details: { wallet, latestNonce, pendingNonce, timeoutMs }`. |
| `InvalidTransactionError` | `INVALID_TRANSACTION` | Invalid request or ref. `details: { field, reason }`. |
| `WalletPausedError` | `WALLET_PAUSED` | Cause: a pinned wallet has a `nonce-conflict` pause. Self-healing pauses (`quarantine`, `funding`, `nonce-gap`) make sends wait for admission instead. `details.reason` reports the first owner that will not clear on its own. |
| `WalletUnavailableError` | `WALLET_UNAVAILABLE` | Cause: every wallet has a `nonce-conflict` pause (`all-paused`), or the pinned address is not configured. `details.reason`. |
| `QueueCapacityError` | `QUEUE_CAPACITY` | Cause: `maxQueuedSubmissions` reached. `details: { limit, inUse }`. |
| `TrackedCapacityError` | `TRACKED_CAPACITY` | Cause: `maxTrackedOperations` reached; or thrown by `waitForConfirmation` for too many lookups. |
| `DeadlineExceededError` | `DEADLINE_EXCEEDED` | Cause: admission or preparation deadline passed. `details.pausedReason` is set when the admission controller observed the wait expire behind a wallet pause; the lifecycle's own deadline can fire first without it. The send category is `"deadline"` either way. |
| `OperationCancelledError` | `OPERATION_CANCELLED` | Cause: the send's `signal` aborted, or shutdown, before broadcast. |
| `RpcRequestError` | `RPC_REQUEST_FAILED` | RPC timeout, transport, malformed, or rejected response. `details` has `kind`, `method`, `endpointId`, `endpointLabel`, `possibleExposure`. |
| `QuoteExpiredError` | `QUOTE_EXPIRED` | Internal: a fee quote expired before signing; ChainCannon re-quotes. |
| `ReplacementLimitError` | `REPLACEMENT_LIMIT` | Internal: a fee bump hit a count or cap limit; handled without surfacing to callers. |
| `UnsafeNonceReleaseError` | `UNSAFE_NONCE_RELEASE` | Ledger refused to release a nonce with possible exposure. Indicates a bug or a faulty custom component. |
| `RevisionConflictError` | `REVISION_CONFLICT` | Store rejected a stale state transition. Custom components only. |
| `OperationNotFoundError` | `OPERATION_NOT_FOUND` | Store lookup for an absent operation. Custom components only. |

## Plugins

`use(plugin, options)` before `init()`. Built-ins: [`maxGas` and `autoFund`](PLUGINS.md). Plugin contract:

```ts
type ChainCannonPlugin<T> = (context: PluginContext, options?: T) => undefined | PluginCleanup;

interface PluginContext {
  registerControlHooks(hooks: ControlHooks): () => void;
  registerGasPolicy(policy: GasPolicy): () => void;
  observe<K extends keyof LifecycleEventMap>(event: K, observer: LifecycleObserver<K>): () => void;
  submitMaintenance(input: MaintenanceSubmission): Promise<SubmissionRef>; // treasury wallet
  waitForConfirmation(ref: SubmissionRef, options?: WaitOptions): Promise<FinalReceiptEvent>;
}
```

Source: [`interfaces/plugin.ts`](../packages/core/src/interfaces/plugin.ts), [`interfaces/gas-policy.ts`](../packages/core/src/interfaces/gas-policy.ts).

## Advanced subpath

`@chaincannon/core/advanced` is **experimental and exempt from semver during 0.x**, including `AdvancedChainCannonConfig`, which alone accepts `components`, `clock`, and `cancellation`. Root `ChainCannonConfig` excludes these fields, and `ChainCannon` rejects them at runtime. Use it to replace a component, wrap one for instrumentation, or build tooling. Source: [`advanced.ts`](../packages/core/src/advanced.ts).

| Kind | Exports |
|---|---|
| Coordinator | `AdvancedChainCannon`: the engine behind `ChainCannon`, with protected observer hooks (`onTxSubmitted`, `onTxConfirmed`, `onTxReverted`, `onTxFailed`, `onTxDropped`, `onTxIncluded`, `onTxReplaced`, `onTxUncertain`), the awaited `onClosing(context)`, and `submitFactory({ factory, runId })`, which builds the request after admission. |
| Default components | `InMemoryNonceLedger`, `DefaultRpcExecutor`, `DefaultTransactionPreparer`, `DefaultBroadcastEngine`, `DefaultConfirmationTracker`, `InMemoryTransactionStore`, `DefaultAdmissionController`, `DefaultCancellationFactory`, `SystemClock`, `MaxGasPolicy` |
| Interfaces | `NonceLedger`, `RpcExecutor`, `TransactionPreparer`, `BroadcastEngine`, `ConfirmationTracker`, `TransactionStore`, `AdmissionController`, `Clock`, `CancellationFactory`, and their option, input, and result types; `ComponentFactories`; `ControlHooks`, `LifecycleHooks`, `BroadcastCheckpoint`, `FundingRequest`, `FundingDecision`, `CloseContext`, `PreparedTransaction`, `OperationControl`; component-side shapes with monotonic `*AtMs` times: `InternalFeeQuote`, `InternalSignedAttempt`, `InternalInclusionEvidence`, `InternalFinalityEvidence`, `InternalOperationTiming`, `InternalRecoveryRecord`. A name exported from both root and `/advanced` is always the same type. |
| Errors | `WalletNotInitializedError` |

Replace or wrap a component through `components`. Each factory receives the options the default would get:

```ts
import { AdvancedChainCannon, DefaultRpcExecutor } from "@chaincannon/core/advanced";

let rpc: DefaultRpcExecutor | undefined;
const cannon = new AdvancedChainCannon({
  chainId,
  rpcEndpoints,
  wallets,
  components: {
    rpc: (options) => (rpc = new DefaultRpcExecutor(options)),
  },
});
// Later: rpc?.health() -> [{ endpointId, endpointLabel, state: "eligible" | "cooldown" | "quarantined", failures, ... }]
```

A custom `AdmissionController` must key pauses by `operationId`, `leaseId`, and `reason` (a reused operation ID gets a new lease), and must provide `WalletGate.yieldForQuoteRefresh()` tickets: refresh outside the held gate, preserve the operation’s position ahead of later initial sends, allow earlier exposed repairs, and remove the ticket on cancellation or lease release.

Custom implementations must keep the safety contracts documented on each interface, for example: a custom `RpcExecutor` must call `onInvoked` immediately before its transport call, and a custom `NonceLedger` must never release a nonce with possible exposure.
