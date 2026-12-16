# Guide

How `@chaincannon/core` works, how to configure it, and what to do when something goes wrong. For signatures see [API.md](API.md); for the formal state machine see [design/reliability.md](design/reliability.md).

- [Concepts](#concepts)
- [Configuration reference](#configuration-reference)
- [Tuning for Base and OP-stack L2s](#tuning-for-base-and-op-stack-l2s)
- [Troubleshooting](#troubleshooting)

## Concepts

### Operation vs attempt

| Term | What it is | Identified by |
|---|---|---|
| Operation | One logical send: one call to `send()` / `sendAndWait()`. Owns exactly one wallet and one nonce for its whole life. | `operationId` (yours via `SendOptions.operationId`, or a random UUID) |
| Attempt | One signed transaction for that operation. A fee bump creates a new attempt at the same nonce with identical `to`, `data`, `value`, gas limit, and fee type. | Transaction hash |

`SubmissionRef` is a snapshot of an operation: `{ operationId, chainId, wallet, nonce, hashes }`, where `hashes` lists every attempt signed so far. Because all attempts share a nonce, at most one of them can execute. The final event's `hash` is the attempt that won, which may not be `hashes[0]`.

`getOperation(operationId)` returns the current `TransactionLogEntry`, including its `phase`:

| Phase | Meaning |
|---|---|
| `preparing`, `prepared` | Admitted; quoting fees and estimating gas. No nonce yet. |
| `reserved`, `signed` | Nonce reserved; transaction signed; checkpoint hook running. Nothing sent yet. |
| `broadcast` | At least one attempt may have reached an RPC. |
| `included` | A receipt was seen but has not reached the requested depth. |
| `final` | Canonical receipt at depth. `confirmed` or `reverted`. |
| `failed-before-broadcast`, `rejected` | Definitely not executed. Nonce released. |
| `dropped` | Quarantined: outcome unknown, repair continues (see below). |

Final and definitely-failed records stay queryable for `retentionTtlMs` (60 s), up to `retentionMaxEntries` (10,000; about 2 KB each). Their `getOperation()` entries retain the phase, any signed reference, and timings, but have empty `attempts` and a zero `broadcastInvocationCount`. A terminal definitely-not-submitted record can be replaced by a new send with the same ID. Cleanup-only operations, and failed operations whose funding hook or funding pause is still outstanding, still own their ID; a temporary `DuplicateOperationError` means retry that same ID later. Quarantined `dropped` operations remain unresolved, so their signed attempts stay available for repair and the close manifest.

### The send path

Each operation goes through these steps in order. Steps 4-8 hold the wallet's gate.

1. **Admission.** Takes an in-flight slot (`maxInFlight`) and picks a wallet: the unpaused wallet with the shortest projected wait (queued sends times its recent gate hold time; round-robin on ties), or the one in `SendOptions.wallet`. If no slot is free, or every eligible wallet is paused for a self-healing reason (`funding`, `nonce-gap`, `quarantine`), the send waits in a bounded queue until `admissionTimeoutMs` or its `signal`. A `nonce-conflict` pause needs intervention, so it fails fast.
2. **`beforeSign` hooks** may rewrite the request. They cannot set a nonce or chain ID.
3. **Quote.** Fees from the latest block, gas from `eth_estimateGas` unless `gas` is given, then every gas policy. No nonce is held, so a policy can defer without blocking the wallet.
4. **Wallet gate.** One operation per wallet at a time from here until RPC acceptance. If its quote expired while queued, it refreshes outside the held gate while retaining its position ahead of later initial sends. Earlier exposed repairs can still pass.
5. **Reserve nonce** from the nonce ledger.
6. **Sign and validate.** The signed bytes are decoded and checked against the reservation (sender, chain, nonce, fields) before anything is sent.
7. **`beforeBroadcast` checkpoint.** Your hook receives a `RecoveryRecord` for the attempt. If it throws, the attempt is not broadcast.
8. **Broadcast** with retries and RPC failover. On acceptance, `send()` resolves and the gate opens for the wallet's next operation.
9. **Track** receipts until the operation is final, then release its in-flight slot.

### Nonce ledger

The ledger is in memory, per wallet, keyed by chain ID and address. It is the reason ChainCannon can pipeline many transactions per wallet without waiting for blocks.

- At `init()`, it reads each wallet's `latest` and `pending` transaction counts. If `pending > latest`, another owner left transactions in the mempool: see [`startupPending`](#configuration-reference).
- Before each RPC call, the attempt is recorded as possibly exposed. From then on, the nonce is released only if every invocation was definitively rejected. A timeout, connection reset, or missing receipt is never treated as "not sent".
- A released nonce is reused by the next operation on that wallet before a new nonce is allocated, so gaps do not form.
- A mined revert consumes the nonce. The operation finishes with `TransactionRevertedError` and is never retried at another nonce.
- `nonce too high` definitively refuses that invocation. With no earlier possible exposure, the send fails safely and releases its reservation; bounded background reconciliation expedites earlier gaps without resetting the allocator. While it runs, the wallet holds a short `nonce-gap` pause, so sends already queued on that wallet wait instead of reusing the refused nonce.
- If a previously accepted attempt exists, a rejected rebroadcast or replacement preserves tracking of the whole family and emits a diagnostic with reason `predecessor-rejected`; it does not quarantine the operation merely for that rejection. An RPC outage or timeout during such a rebroadcast emits `predecessor-accepted` and keeps tracking the same way. For `nonce too low`, receipts across the family are checked first.
- Without earlier acceptance, if an RPC answers `nonce too low` and none of the operation's hashes has a receipt, the outcome remains unknown. The operation is quarantined with reason `nonce-conflict` and its wallet pauses; a missing receipt alone is not proof that another transaction used the nonce.

### Fees and fee bumping

| Topic | Behavior |
|---|---|
| Automatic fees | Omit `fees` or pass `{ type: "auto" }`. If the latest block has `baseFeePerGas`, ChainCannon sends EIP-1559 with `maxFeePerGas = 2 x baseFee + tip`, tip from `eth_maxPriorityFeePerGas`. Without a base fee it sends legacy at `eth_gasPrice`. |
| Missing tip method | If the RPC does not support `eth_maxPriorityFeePerGas`, the tip is `fallbackPriorityFeePerGasWei`, or `eth_gasPrice - baseFee` if unset. |
| Freshness | A quote expires after `feeQuoteTtlMs` (2 s). A newer block makes a legacy quote stale at once, and an EIP-1559 quote stale when its base fee rose more than one block's maximum (12.5%). An expired quote triggers a re-quote outside the gate without losing its place ahead of later initial sends; stale prices are never reused. |
| Explicit fees | `{ type: "eip1559", maxFeePerGas, maxPriorityFeePerGas }` or `{ type: "legacy", gasPrice }` are used as given and still pass gas policies. |
| Gas limit | `request.gas`, or `eth_estimateGas x gasLimitMultiplierBps / 10000` (default 1.2x). Estimation omits fee fields, so a low balance does not fail it and an underfunded wallet reaches `autoFund` at broadcast. An estimation revert fails the send with category `"estimation"`; nothing is sent and no nonce is consumed. |
| When to bump | After `replacement.afterMs` (30 s) without inclusion, checked every `replacement.repairIntervalMs` (5 s). |
| Bump size | `max(highest exposed fee x bumpBps / 10000, 2 x fresh baseFee + bumped tip)`, at least +1 wei. Default `bumpBps` 11250 (12.5%). Both fee cap and tip are bumped. |
| Limits | At most `replacement.maxReplacements` (3) per operation. A bump that would exceed `replacement.maxFeePerGasWei` / `maxPriorityFeePerGasWei` or a [`maxGas`](PLUGINS.md#maxgas) cap is not sent; the operation keeps waiting on, and rebroadcasting, its existing attempts. |
| Underpriced replacement | With a known earlier attempt, an underpriced bump invalidates fees and schedules a bounded retry. Without a known predecessor, replacement-underpriced remains unknown with reason `nonce-conflict`; it does not prove that our operation was never sent. |

Each bump emits a `replaced` event with `reason: "fee-bump"`.

### Confirmation tracking

- A sweep runs every `confirmationPollIntervalMs` (1 s) and reads receipts for every tracked attempt, at most `maxReceiptConcurrency` (16) at a time. Read failures rotate endpoints and keep the operation pending.
- First receipt seen: `included` event. Final: the receipt is re-read at `confirmations` depth and its block hash must match the canonical block at that height. If the receipt disappears or moves (reorg), tracking resumes.
- `trackingTimeoutMs` (120 s, from the first possible broadcast) is the deadline for reaching final. Past it, the operation is quarantined.
- A caller's wait (`waitForConfirmation`, `sendAndWait`) has its own `waitTimeoutMs` (120 s). A wait timeout rejects with `SubmissionUnknownError` (`reason: "wait-timeout"`) but tracking continues. Aborting a wait's `signal` cancels the wait, never the transaction.
- `waitForConfirmation(ref)` for a ref this instance does not know (for example from a previous process) does a read-only receipt lookup across `ref.hashes`. It never broadcasts or reserves a nonce. The result has `revision: null` and `latency: null`. Pass every hash you checkpointed, because a fee bump may have won. Lookups use the `maxTrackedOperations` lookup budget, which they share with funding watches for `unknown` funding refs.
- If the operation ID was reused and the retained record holds none of the ref's hashes, the wait rejects with `InvalidTransactionError` reason `"superseded"`. `SubmissionFailedError` comes only from the retained record that holds the ref's hash; with no retained record, the lookup reports what the chain shows.

### Quarantine and self-repair

When an operation reaches `trackingTimeoutMs` without a final receipt, or the broadcast budget runs out while its outcome is uncertain:

1. Its phase becomes `dropped`. An unresolved `send()` rejects with `SubmissionUnknownError`; confirmation waits keep waiting within their own deadlines.
2. A `dropped` event fires.
3. Its wallet pauses for new operations (pause reason `quarantine`). Automatic wallet selection skips it.
4. Background repair continues for the same operation every `replacement.repairIntervalMs`: it rebroadcasts the stored bytes and fee-bumps within the replacement limits. This is safe because the nonce can execute only once.
5. If any attempt lands, a `confirmed` or `reverted` event fires with `late: true`, and the wallet resumes.

A quarantined operation keeps its slot in `maxTrackedOperations` and its nonce. `waitForConfirmation` on it waits for late settlement until the caller's timeout or cancellation. It resolves on late success or rejects with `TransactionRevertedError` on a late revert. A timeout rejects with `SubmissionUnknownError`, reason `wait-timeout`; tracking and repair continue. ChainCannon never assigns a quarantined nonce to different calldata.

### Reconciling an unknown outcome

| Where you are | How to resolve a `SubmissionUnknownError` ref |
|---|---|
| Same process | Call `waitForConfirmation(ref)` with a fresh caller timeout, listen for `confirmed` / `reverted` with that `operationId` (`late: true`), or poll `getOperation(operationId)?.phase`. |
| Any process | `waitForConfirmation(ref)` with every hash you checkpointed. It resolves, rejects with `TransactionRevertedError`, or rejects with `SubmissionUnknownError` if nothing is final before the timeout. |
| Proving it never executed | A higher mined nonce and missing receipts alone do not prove non-execution: the provider may lack historical data. Before sending the business operation again, obtain authoritative evidence that a different transaction consumed that nonce and check the business result. Preserve every attempt hash in the checkpoint. |

### RPC failover

| Topic | Behavior |
|---|---|
| Chain check | Each endpoint must answer `eth_chainId` with the configured `chainId` before use. A mismatch quarantines it for the life of the instance. |
| Selection | Each endpoint is scored per method class from recent success rate and latency; reads are spread in proportion to the score. A recovering endpoint ramps back over 30 s. |
| Pinning | Each wallet's sends are pinned to one endpoint, chosen to balance pinned wallets by score. A pin moves at once when its endpoint cannot send, when it scores under half the best (at most every 10 s), or when its endpoint carries over twice its fair share for 10 s. |
| Breaker | Two consecutive hard failures (transport error, timeout, 5xx, malformed body) take an endpoint out for 2 s, doubling on repeated failure up to `maxRpcCooldownMs` (300 s); `rpcCooldownMs` (30 s) caps the first window. Probes bring it back. |
| Rate limits | A 429 pauses only the method class that hit it (sends or reads), for `Retry-After` or about 1 s, doubling on repeats. A send 429 no longer stops reads on that endpoint. |
| Reads | Bounded by `rpcTimeoutMs` (15 s, covering the whole response body) and retried on other endpoints up to `rpcReadMaxAttempts` (3). |
| Broadcast | Up to `broadcastRetry.maxInvocations` (3) sends of the same signed bytes within `broadcastRetry.timeoutMs` (30 s), backing off from `initialBackoffMs` (250 ms) to `maxBackoffMs` (5 s), preferring a different endpoint each time. |
| Ambiguous responses | Timeout, reset, HTTP error, or malformed body: treated as possibly accepted; ChainCannon probes for the hash, then retries. `already known`: accepted. `nonce too low`: probes every attempt's receipt. |
| Definitive rejections | Insufficient funds, underpriced, intrinsic gas, invalid transaction. These release the nonce only if no earlier invocation was uncertain or accepted. |
| All endpoints cooling | Work waits until one is eligible or its deadline passes. Cooling endpoints are never forced healthy. |

### Lifecycle and shutdown

States: `new` -> `initializing` -> `open` -> `closing` -> `closed`. A failed `init()` returns to `new` and can be retried. A closed instance cannot reopen. Plugins and gas policies must be registered before `init()`.

| `close()` mode | Behavior |
|---|---|
| `"drain"` (default) | Rejects new sends. Admitted operations continue, including fee bumps and confirmation tracking, until they settle or `timeoutMs` (60 s) passes. |
| `"cancel"` | Rejects new sends and stops starting new broadcasts immediately. Operations not yet broadcast fail as not submitted. |

Neither mode can recall a transaction that may already be on the network. `close()` returns `CloseResult`:

- `complete`: `true` when nothing is unresolved and no cleanup failed.
- `unresolved`: one `RecoveryRecord` per operation that may still execute (`ref`, signed attempts, state). Persist these refs and reconcile them later.
- `cleanupErrors`: sanitized failures from plugins, the tracker, or the RPC layer.

Waits still pending at close reject with `SubmissionUnknownError` (`reason: "shutdown"`). Concurrent `close()` calls share one result.

### Events

Register with `cannon.on(event, observer)`; remove with `off`. Observers run after internal bookkeeping. A throwing or rejecting observer is reported to `diagnostic` and never affects the transaction.

| Event | Payload | When |
|---|---|---|
| `submitted` | `SubmittedEvent` | First RPC acceptance of an operation |
| `included` | `IncludedEvent` | Receipt first seen (not yet final) |
| `confirmed` | `FinalReceiptEvent` | Final with `status: 1`. `late: true` after quarantine. |
| `reverted` | `FinalReceiptEvent` | Final with `status: 0` |
| `replaced` | `ReplacementEvent` | New fee-bump attempt (`fee-bump`) or another attempt won (`sibling-finalized`) |
| `submissionFailed` | `{ entry, failure: SubmissionFailedError }` | Operation definitely not sent |
| `uncertain` | `{ entry, failure: SubmissionUnknownError }` | Outcome became unknown during broadcast (retry budget spent, nonce conflict, cancellation); usually followed by `dropped` |
| `dropped` | `{ entry, failure: SubmissionUnknownError }` | Operation quarantined |
| `diagnostic` | `DiagnosticEvent` | Contained tracker, internal, or observer failure; a blocked fee bump includes `operationId` and reason `replacement-limit` or `absolute-cap`; a lifted funding pause reports `funding-unknown-expired` (timeout) or `funding-watch-failed` (lookup error). |

## Configuration reference

All durations are milliseconds. All wei and basis-point values are `bigint`. The configuration is copied and frozen at construction. Invalid values throw `ConfigurationError` with `details.field`. Counts and durations must be positive safe integers unless noted.

### Required

| Option | Type | Description |
|---|---|---|
| `chainId` | `number` | Chain every endpoint must serve. |
| `wallets` | `WalletSigner[]` | Execution wallets. Non-empty, unique addresses. Use `createEoaSigner(privateKey)` or a custom signer. |
| `rpcEndpoints` | `RpcEndpointOptions[]` | Non-empty. Each has a unique `endpointId` and an `http(s)` `url` without `user:pass@`. |

### Optional

| Option | Default | Description |
|---|---|---|
| `treasury` | none | Funding wallet for `autoFund`. Must not also be in `wallets`. |
| `startupPending` | `"wait"` | At `init()`, if a wallet has pending transactions from another owner: `"wait"` up to `trackingTimeoutMs` for them to mine, `"error"` to fail at once. Both fail with `UnreconciledWalletError`. |
| `trackingTimeoutMs` | `120000` | Deadline from first possible broadcast to final receipt before quarantine. Also bounds the startup wait. |
| `waitTimeoutMs` | `120000` | Default timeout for `waitForConfirmation` and `sendAndWait`. |
| `admissionTimeoutMs` | `120000` | Maximum wait in the admission queue. Overridable per send. |
| `preparationTimeoutMs` | `30000` | Budget for hooks, quoting, policy deferral, waiting for the wallet gate, signing, and checkpointing. |
| `confirmations` | `1` | Block depth required for final. |
| `confirmationPollIntervalMs` | `1000` | Receipt sweep interval. |
| `maxReceiptConcurrency` | `16` | Concurrent receipt reads per sweep. |
| `rpcTimeoutMs` | `15000` | Per-request timeout, including the response body. |
| `rpcCooldownMs` | `30000` | Upper bound on an endpoint's first breaker window (the window itself is 2 s, doubling on repeated failure). |
| `maxRpcCooldownMs` | `300000` | Breaker and rate-limit window ceiling. |
| `rpcReadMaxAttempts` | `3` | Attempts per read across endpoints. |
| `maxInFlight` | `500` | Operations from admission until final receipt or quarantine. |
| `maxTrackedOperations` | `1000` | Operations still owning a nonce, including quarantined ones. Keep it above `maxInFlight`. When full, sends fail fast. |
| `maxQueuedSubmissions` | `1000` | Each admission queue holds at most this many sends: sends waiting for an in-flight slot, and sends waiting because every eligible wallet has a self-healing pause. Pause waiters never delay sends to open wallets. `0` disables queueing, so a self-healing pause fails new sends immediately with category `"capacity"`. |
| `maintenanceSlots` | `1` | Capacity reserved for treasury funding, separate from `maxInFlight`. |
| `retentionTtlMs` | `60000` | How long final and failed records stay queryable. Retained final records also block duplicate IDs. `0` allowed. |
| `retentionMaxEntries` | `10000` | Cap on retained final and definitely-failed records. Eviction ends in-memory duplicate detection; keep durable IDs in your application. |
| `feeQuoteTtlMs` | `2000` | Fee quote lifetime. |
| `gasLimitMultiplierBps` | `12000n` | Multiplier on estimated gas, in basis points. Minimum `10000n`. |
| `fallbackPriorityFeePerGasWei` | none | Tip when the RPC lacks `eth_maxPriorityFeePerGas`. |
| `broadcastRetry.maxInvocations` | `3` | Sends of one signed attempt per broadcast pass. |
| `broadcastRetry.timeoutMs` | `30000` | Time budget for one broadcast pass. |
| `broadcastRetry.initialBackoffMs` | `250` | First retry delay. |
| `broadcastRetry.maxBackoffMs` | `5000` | Retry delay ceiling. |
| `replacement.afterMs` | `30000` | Age without inclusion before a fee bump. |
| `replacement.maxReplacements` | `3` | Fee bumps per operation. `0` disables bumping. |
| `replacement.bumpBps` | `11250n` | Bump multiplier. Minimum `11000n` (10%, the usual node minimum). |
| `replacement.repairIntervalMs` | `5000` | How often stuck and quarantined operations are checked for rebroadcast or bump. |
| `replacement.maxFeePerGasWei` | none | Absolute fee cap (or gas price for legacy) for bumps only. |
| `replacement.maxPriorityFeePerGasWei` | none | Absolute tip cap for bumps only. |
| `estimateCache.enabled` | `false` | Reuse gas estimates for identical requests within the same block. |
| `estimateCache.ttlMs` | `2000` | Estimate lifetime. |
| `estimateCache.maxEntries` | `1024` | Estimate cache size. |
| `gasPolicy` | none | A `GasPolicy` evaluated before plugin policies. See [PLUGINS.md](PLUGINS.md#writing-a-gas-policy). |
| `controlHooks` | `[]` | `beforeSign`, `beforeBroadcast`, `onFundingRequired` hooks. See [API.md](API.md#control-hooks). |
| `diagnostic` | none | Receives `DiagnosticEvent` for contained failures (observers, background repair, cleanup). |
| `clock`, `cancellation`, `components` | defaults | Advanced-only: accepted by `AdvancedChainCannonConfig` and `AdvancedChainCannon`, not root `ChainCannon`. See [API.md](API.md#advanced-subpath). |

Per-call options: `send(request, { operationId, wallet, signal, admissionTimeoutMs })`, `sendAndWait` adds `waitTimeoutMs`, `waitForConfirmation(ref, { timeoutMs, signal })`, `close({ mode, timeoutMs })`. `operationId` must be non-empty and must not start with `lookup:`.

## Tuning for Base and OP-stack L2s

Base mainnet is chain `8453`, Base Sepolia `84532`. Blocks arrive every 2 seconds.

| Setting | Suggestion | Why |
|---|---|---|
| Wallets | Size for your target rate: target tx/s divided by the per-wallet rate you measure. | Per-wallet throughput is bounded by one broadcast round trip. More wallets is the main lever. |
| `maxInFlight` | Start around 4–16 admitted operations per wallet; measure RPC and confirmation latency, then adjust. Raise `maxTrackedOperations` above it. | The slot is held until the final receipt. |
| `confirmationPollIntervalMs` | `500`-`1000` | Matches 2 s blocks. Lower values add receipt reads per tracked transaction. |
| `replacement.afterMs` | `6000`-`10000` (3-5 blocks) | The 30 s default is tuned for L1. On L2 a transaction not included after a few blocks is usually underpriced. |
| `trackingTimeoutMs` | `30000`-`60000` | Surfaces stuck transactions sooner. Keep it well above `replacement.afterMs` so bumps happen before quarantine. |
| `confirmations` | `1` is common | Depth on the L2 chain, not L1 finality. Raise it if your business logic needs more safety. |
| `gas` | Pass a measured limit for repetitive calls such as mints | Skips one `eth_estimateGas` per send. Too low a limit makes the transaction revert and consume its nonce. |
| RPC endpoints | Two or more providers | Hosted RPCs rate-limit bursts; cooldown and pinning spread load and survive outages. |

**L1 data fee.** OP-stack chains charge an L1 data fee per transaction on top of `gasUsed x effectiveGasPrice`. It depends on calldata size and the L1 blob fee. `maxExecutionFeeWei` (in `maxGas`) and the balance `autoFund` computes for a top-up do not include it. Keep wallet balances, and `autoFund.refundAmountWei`, above the execution cost with margin.

```ts
const cannon = new ChainCannon({
  chainId: 8453,
  rpcEndpoints: [
    { endpointId: "provider-a", url: process.env.RPC_A! },
    { endpointId: "provider-b", url: process.env.RPC_B! },
  ],
  wallets, // sized for your target rate
  maxInFlight: 1_000,
  maxTrackedOperations: 2_000,
  confirmationPollIntervalMs: 500,
  trackingTimeoutMs: 60_000,
  replacement: { afterMs: 8_000 },
});
```

## Troubleshooting

`SubmissionFailedError` carries `category` and `stage`; the underlying error, when there is one, is in `error.cause`.

| Symptom | Cause | What to do |
|---|---|---|
| `init()` rejects with `UnreconciledWalletError` | At startup a wallet's pending nonce exceeded its latest nonce (`details.pendingNonce` vs `details.latestNonce`) and did not settle within `trackingTimeoutMs`. A previous process left transactions in the mempool, or another process is using the wallet. | Make sure only one process owns each wallet. Wait for the leftovers to mine and retry `init()`, or raise `trackingTimeoutMs`. Reconcile the previous process's persisted refs with `waitForConfirmation(ref)`. |
| `SubmissionFailedError`, category `"paused"`, cause `WalletPausedError` (`nonce-conflict`) | The pinned wallet (`SendOptions.wallet`) has a nonce conflict that will not clear on its own. | Verify one process owns the wallet and reconcile the reported hashes. Pin another wallet meanwhile. |
| Category `"capacity"`, cause `WalletUnavailableError` (`all-paused`) | Every wallet is paused by a `nonce-conflict`. | As above; add wallets. |
| Sends wait longer, then fail with category `"deadline"` | Every usable wallet was paused by `funding`, `nonce-gap`, or `quarantine` for longer than `admissionTimeoutMs`. Sends queue rather than fail so a consumer gets backpressure. | Look for `dropped` events, stuck transactions, and treasury balance. Check RPC health and fee caps. Add wallets. A quarantine clears when the stuck operation lands (late `confirmed` / `reverted`). |
| Category `"capacity"`, cause `QueueCapacityError` or `TrackedCapacityError` | Backpressure: the queue or the tracked-operation budget is full. | Retry later (nothing was sent). If it is steady-state, raise `maxQueuedSubmissions` / `maxTrackedOperations` or add wallets. Many quarantined operations also fill the tracked budget. |
| Category `"deadline"` | The admission wait (`admissionTimeoutMs`) or preparation budget (`preparationTimeoutMs`) ran out. Often more sends are admitted than the wallets can broadcast in time, so they time out waiting for the wallet gate. | Add wallets, lower `maxInFlight`, or raise the timeouts. A slow `beforeBroadcast` hook also causes this. |
| Category `"estimation"` | `eth_estimateGas` reverted: the call would fail on chain. | Fix the call. Nothing was sent and no nonce was consumed. Passing an explicit `gas` skips estimation, but the transaction will then revert on chain and consume its nonce. |
| Category `"policy"` | A gas policy (for example `maxGas`) rejected the initial attempt. | Raise the cap or retry when fees drop. |
| Category `"rpc-rejected"`, stage `"rejection"` | Every invocation was definitively rejected (insufficient funds, gas-underpriced, nonce-too-high, intrinsic gas, invalid). | Nothing executed; the nonce is or will be released. Retry the same ID after cleanup. For insufficient funds, fund the wallet or use [`autoFund`](PLUGINS.md#autofund). |
| Stage `"checkpoint"` | Your `beforeBroadcast` hook threw. | The attempt was not broadcast. Fix the store and retry. |
| Category `"shutdown"` | The instance is closing or closed. | Expected during shutdown; the message should be redelivered. |
| `SubmissionUnknownError`, reason `"broadcast-budget"` | Broadcast retries ran out after at least one ambiguous response (timeout, reset). | Treat as possibly sent. Repair continues in the background. Check RPC health. |
| Reason `"tracking-deadline"` | No final receipt within `trackingTimeoutMs`. The operation is quarantined. | Usually underpriced or dropped by the mempool. Repair continues; check fee caps and `maxReplacements`. |
| Reason `"nonce-conflict"` | `nonce too low` without known acceptance/receipts, or replacement-underpriced without a known predecessor. Missing receipts do not prove which transaction consumed the nonce. | Verify one process owns the wallet, preserve all hashes, and reconcile. Never reset the allocator or send the business operation at a new nonce on this evidence alone. |
| `nonce too high` in a definite rejection | The endpoint refused a future nonce, often because an earlier operation has not reached it. | Retry the same operation ID after cleanup. Background reconciliation expedites earlier gaps; check earlier accepted hashes and RPC health. |
| Reason `"wait-timeout"` | Your wait ended before the transaction was final. Tracking continues. | Wait again later, or use events. |
| Reason `"cancelled"` / `"shutdown"` | The send's `signal` aborted, or `close()` ran, after a possible broadcast. | Persist the ref and reconcile. |
| Reason `"tracking-error"` | An unexpected error while waiting after submission. | Reconcile the ref; check `diagnostic` output. |
| A stuck transaction is not being bumped | `maxReplacements` is used up, or the next bump would exceed `replacement.maxFeePerGasWei` / `maxPriorityFeePerGasWei` or a `maxGas` cap. The operation keeps rebroadcasting its existing attempts. A `diagnostic` identifies the `operationId` and `reason: "replacement-limit"` or `"absolute-cap"`. `ReplacementLimitError` is handled internally and not thrown to callers. | Raise the caps or `maxReplacements`, or wait for the base fee to fall. |
| Sends stall, `diagnostic` shows RPC failures | Every endpoint is cooling down after failures. | Add providers, check rate limits, or lower `maxRpcCooldownMs`. `diagnostic` events with component `rpc-health` show breaker and rate-limit transitions. A wrong-chain endpoint is quarantined for good; check `chainId`. |
| `ConfigurationError` from the constructor | Invalid configuration; `details.field` names it. | Fix that field. |
| `ConfigurationFrozenError` from `use()` | Plugins and policies must be registered before `init()` (or the first send). | Call `use()` first. |
| Direct `DuplicateOperationError` | That ID is active, unresolved, finalized and still retained, or still cleaning up a definite failure (nonce release or an outstanding funding decision). | Preserve its durable row. Reconcile `error.ref` when available; before signing it is absent, so inspect `getOperation` or retry the same ID later. Never infer that a new operation is safe. |

### What happens to the nonce

| Situation | Nonce consumed? | Surfaces as |
|---|---|---|
| Mined, success | Yes | Resolve / `confirmed` |
| Mined, revert | Yes, never retried at another nonce | `TransactionRevertedError` / `reverted` |
| Estimation revert, policy rejection, signing failure, checkpoint failure | No, reused by the next send | `SubmissionFailedError` |
| RPC definitively rejects every invocation | No | `SubmissionFailedError`, category `"rpc-rejected"` |
| Stuck or dropped from the mempool | Held by the operation; repaired with the same calldata | `dropped` at `trackingTimeoutMs`; confirmation waits remain pending until their own deadline or late `confirmed` / `reverted` settlement |
| Fee bump wins | Yes, by the replacement | `confirmed` with the replacement's `hash`; `replaced` events |
| Reorg removes an included receipt | Not until it is final again | Tracking resumes; no final event until canonical at depth |
| Nonce used by a foreign transaction | Yes, by someone else | Operation quarantined, wallet paused; `SubmissionUnknownError`, reason `"nonce-conflict"` |
