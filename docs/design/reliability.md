# ChainCannon v0.1.0 reliability design

This is a design record for maintainers. It explains why the send path behaves as it does. For usage, see the [Guide](../GUIDE.md).

Status: accepted. Section 0 takes precedence over the detailed contracts below.

Scope: one process exclusively owns each configured wallet, including treasury wallets.
Multiple processes may use different wallets. Shared-wallet coordination and distributed locking are out of scope.
All nonce keys include chain identity: `nonce:${chainId}:${address.toLowerCase()}`.
A shared cache does not relax the ownership rule.

This replaces the unsafe reset/drop assumptions of the pre-0.1 implementation.
Keep interfaces under `src/interfaces`, defaults under `src/defaults`, typed errors, and files below 300 lines.
Use `performance.now()` for deadlines, cooldowns, retention, and latency; epoch timestamps are metadata only.
All fee, value, and gas arithmetic uses `bigint`.

## 0. Amendments

**A1. Narrow the wallet gate.** Fee quoting and gas estimation run before nonce reservation; they do not need a nonce. The per-wallet gate covers only reserve → sign → broadcast → acceptance evidence. Per-wallet throughput is therefore bounded by one broadcast round trip (1 to 2.4 tx/s per wallet measured on hosted RPCs in October 2026); throughput scales by adding wallets. The [Guide](../GUIDE.md) documents this.

**A2. Crash recovery is slimmed for v0.1.0.** Keep the `beforeBroadcast(checkpoint)` hook (lets an application persist operation ID + hash before exposure) and `waitForConfirmation(ref)` with receipt lookup for hashes the instance does not know. Defer constructor `recoveryRecords` and `recover(operationId)` to a later release. At initialization, if a wallet's pending nonce exceeds its latest nonce (leftovers from a previous process), the default `startupPending: "wait"` waits up to `trackingTimeoutMs` for the gap to close and then rejects with `UnreconciledWalletError`; `startupPending: "error"` rejects immediately. No automatic filler transactions.

**A3. Quarantine repairs itself for the same operation.** When the tracking deadline expires, the caller's wait rejects promptly with `SubmissionUnknownError` (as designed) and the wallet pauses new allocation. Background repair then continues automatically for *that same operation*: rebroadcast identical bytes and same-nonce fee bumps within the replacement caps. This is always safe because a nonce can execute at most once. If any family hash is later included, emit the normal late `confirmed`/`reverted` notification for the operation ID and unpause the wallet. Only reassigning the nonce to different calldata requires explicit action (deferred with A2).

**A4. Compatible contract migrations.** New contract revisions begin with additive types: new interfaces and types live in new files next to the old ones. Implementations migrate behind those contracts before the public exports change; remove obsolete modules after integration checks pass.

**A5. Replacement fees follow the market.** Each same-nonce replacement uses `max(bump(previous highest exposed fees), 2 × freshBaseFee + bumpedTip)` (the bump is the ceil 12.5% rule, at least 1 wei). The relative 2× cumulative cap from §4 is dropped: when the base fee doubles, a stuck transaction is exactly the case that needs higher fees. Replacements are bounded by `maxReplacements` and by the user's absolute caps (`maxFeePerGasWei` / `maxExecutionFeeWei` via `maxGas`); a replacement that would exceed an absolute cap is not sent and the operation keeps waiting on its existing attempts. The former relative multiplier option and default are removed.

**A6. Fee invalidation and control contracts:** `TransactionPreparer.invalidateFees(chainId)`; broadcast `unknown` reason `"underpriced"` (replacement-underpriced with a known predecessor — bump again, distinct from budget exhaustion); `WalletPause.reason` gains `"nonce-gap"`; cancellation stage gains `"initialization"`; `WalletNotInitializedError`; the ledger startup wait ends at `control.deadlineMs`; all unit tests are typechecked via `packages/core/tests/tsconfig.json`.

**A7. Pre-release API polish.** A retained duplicate ID rejects `send` / `sendAndWait` directly with `DuplicateOperationError`, the fourth outcome error. Its optional `.ref` identifies the existing signed operation; it is absent before signing. Preserve the original durable record. A duplicate never authorizes a new-operation retry. Retained confirmation waits continue through `dropped` / quarantine until late settlement, caller timeout/cancellation, or shutdown, overriding A3's immediate-wait rejection. Quarantine still emits `dropped` and preserves nonce ownership and background repair.

`WalletPausedError.details.reason` reports the actual pause owner. Blocked fee bumps emit `diagnostic` with `operationId` and `reason: "replacement-limit" | "absolute-cap"`. Remove unused endpoint `wsUrl` / `weight`, error classes `AdmissionCapacityError`, `WalletNonceConflictError`, and `CleanupError`, unknown reason `replacement-cap`, stale `ReplacementLimit.reason` value `multiplier` superseded by A5, and `autoFund.lowBalanceThresholdWei`. Rename `autoFund.minBalanceWei` to `minTopUpWei`, a floor for the transfer amount, not a target wallet balance. Node's minimum version is 20.3.0. The smoke launcher accepts exported environment variables on all supported versions and loads an optional `.env` with `--env-file` only on Node 20.6+.

**A8. Lifecycle and public contract corrections.** A funding pause is installed synchronously before releasing the wallet gate and stays owned through retry disposition or successful nonce cleanup. `nonce-too-high` is a definite refusal of that invocation; when no earlier exposure is possible, release the reservation and report not-submitted while bounded background reconciliation expedites earlier gaps. The reconcile task owns a `nonce-gap` wallet pause until it finishes or times out, so queued sends wait rather than reuse the refused nonce. Never reset the allocator. A rejected or unresolved replacement or rebroadcast cannot erase earlier accepted family evidence: probe all family receipts for nonce-too-low, preserve tracking, and report a `predecessor-rejected` or `predecessor-accepted` diagnostic without adding quarantine. Replacement-underpriced without a known predecessor remains unknown/nonce-conflict.

A terminal definitely-not-submitted record may be replaced by a new send with the same operation ID after nonce cleanup succeeds. Active, unresolved, finalized, and cleanup-only IDs remain protected, as do IDs whose earlier attempt still owns a funding pause or pending funding decision. Pause owners are keyed by operation ID, lease ID, and reason, so an earlier lease never resumes a later lease's pause. An `unknown` funding ref is tracked through the read-only confirmation lookup, so an external treasury transfer can lift the pause; after `trackingTimeoutMs` the pause lifts with a `funding-unknown-expired` diagnostic, and a lookup error lifts it with `funding-watch-failed`. A wait reports `SubmissionFailedError` only from the retained record whose own hashes include the ref's; a retained record for the same ID with disjoint hashes yields `InvalidTransactionError` reason `superseded`; with no record, the read-only lookup reports chain truth. No memory of earlier uses is kept, because identical bytes re-signed under a reused ID would make that memory contradict the chain. Capacity is checked before replacing the old terminal record; replacement removes its aliases and settles its waiters. Late callbacks cannot mutate a newer operation that reused the ID.

An expired quote yields the held wallet gate through a required quote-refresh ticket. The operation requotes outside the gate without losing priority over later initial sends for up to one `feeQuoteTtlMs`; a slower requote (such as a policy defer) drops the ticket and rejoins the queue. Earlier exposed repair work and other wallets may proceed. Cancellation, timeout, or lease release removes the ticket. This applies both before nonce reservation and after a safely released reservation when signing detects staleness.

Root exports every named type required by public hooks, policies, plugins, signers, results, and errors. `clock`, `cancellation`, and `components` belong only to `AdvancedChainCannonConfig` and `AdvancedChainCannon`. Public persisted timestamps use `*AtEpochMs`; elapsed durations remain monotonic. Operation timing is stamped from the lifecycle clock when written; attempt and evidence times are projected through one lifecycle-clock anchor, never the store clock. `OperationControl.deadlineMs` and advanced scheduling protocols remain monotonic execution controls. Public log/event types and plugin observations omit `runId`; advanced hooks retain it. `gasLimitMultiplierBps` replaces `gasBufferBps`, with `12000n` meaning 1.2x. Contained tracker-observation failures use the diagnostic sink.

**A9. Free-tier and fast-chain throughput.** Testnet runs (Arbitrum Sepolia at ~4 heads/s, free-tier gateways, injected 503/blackhole chaos) showed preparation stalling rather than slowing down. None of these changes touch outcome classification; all of them act before exposure or on endpoint selection.

- *Quote freshness.* A newer head stales an EIP-1559 quote only when its base fee is more than 12.5% (one block's maximum EIP-1559 rise) above the quote's base fee; the 2 s TTL, generation invalidation after underpricing, and legacy quotes' any-new-head rule are unchanged. Evidence: with the strict new-head rule, 720 of 919 signed reservations on Arbitrum were released as stale, wallet-gate waits averaged 15 s and 111 of 300 sends hit the preparation deadline.
- *Requotes keep the operation's gas estimate.* Estimation is fee-less, so a requote after an expired quote refreshes fees only. Evidence: on Base Sepolia each requote re-ran a ~0.7 s estimate, making the per-wallet cycle slower than the arrival rate.
- *Preparation retries transient reads.* Fee-quote and estimate reads that the default executor classifies as transient (gateway "temporary internal error" codes, rate limits, timeouts, transport failures) retry with 250 ms → 5 s backoff until the preparation deadline instead of failing after one executor read budget. Non-transient rejections (for example a revert during estimation) still fail preparation at once.
- *Cooldown escalation.* Failures of requests already in flight when a cooldown began count once, so a burst of concurrent failures no longer jumps an endpoint to the 300 s cap.
- *Provider health.* Endpoint cooldowns, selection and wallet pinning are now governed by docs/design/provider-health.md (per-endpoint breaker, per-method-class rate-limit cells, weighted selection, load-aware pins), and admission picks the least-busy wallet (§10 there). Outcome classification (`sendErrorEvidence`) is unchanged; a contract test asserts identical evidence with health on and off.
- *Broadcast exclusion is a preference.* A broadcast retry avoids the endpoint that just failed only while another endpoint is eligible; otherwise it may reuse the excluded endpoint after that endpoint's own cooldown, rather than waiting for a longer cooldown elsewhere.
- *Review follow-ups.* A `-32603` carrying a revert or insufficient-funds message is a terminal rejection, not a transient read. A cooldown burst never shortens or skips a later hard failure's cooldown (the retry time takes the maximum; the failure count still rises once). Requotes cache the pre-policy gas estimate, so a gas-multiplying policy does not compound. A replacement quote leaves `max(2 s, 25%)` of the broadcast window for the broadcast itself and falls back to rebroadcasting the latest attempt when quote reads are exhausted. A replacement rejected for insufficient funds after an earlier acceptance requests funding for `value + gas × maxFeePerGas` of that attempt (funding never touches the nonce, so the possibly-accepted guard does not apply) and expedites the next repair pass; the outcome stays Unknown until evidence.

## 1. Transaction lifecycle state machine

### Identity and ownership

**DECISION:** distinguish a logical operation from its signed transaction attempts.
One operation owns one wallet/nonce pair and may produce several same-nonce fee replacements.
An operation ID is stable; transaction hashes identify attempts.
Replacement attempts must preserve chain ID, sender, nonce, destination, calldata, value, gas limit, and transaction type.
A mined revert consumes the nonce and finishes the operation unsuccessfully; it is never automatically retried at another nonce.

The lifecycle coordinator is the sole writer of operation state.
The broadcaster and tracker return results/observations; they never release capacity or rewrite nonce state themselves.
A stable `TransactionStore` replaces shared mutable `txLog` maps.
Bench receives immutable snapshots through hooks rather than capturing the store’s backing map.

```mermaid
stateDiagram
    [*] --> reserved: admit and reserve
    reserved --> prepared: estimate and approve policy
    prepared --> signed: sign and validate serialization
    reserved --> failed_before_broadcast: preparation fails
    prepared --> failed_before_broadcast: signing fails
    signed --> failed_before_broadcast: cancel before invocation
    signed --> broadcast_ambiguous: commit attempt before RPC invocation
    broadcast_ambiguous --> broadcast_accepted: acceptance or positive lookup
    broadcast_ambiguous --> rejected: definitive rejection without prior uncertainty
    broadcast_ambiguous --> included: receipt found
    broadcast_accepted --> included: receipt found
    broadcast_accepted --> broadcast_ambiguous: replacement attempt starts
    included --> broadcast_accepted: receipt disappears or changes chain position
    included --> final: canonical receipt reaches depth
    broadcast_ambiguous --> dropped: reconciliation deadline exhausted
    broadcast_accepted --> dropped: tracking deadline exhausted
    dropped --> included: later reconciliation finds receipt
    dropped --> broadcast_ambiguous: explicit same-operation recovery
    final --> [*]
    rejected --> [*]
    failed_before_broadcast --> [*]
```

**DECISION:** add `rejected` rather than calling an explicit RPC rejection “failed before broadcast.”
**DECISION:** `dropped` means tracking expired with an unresolved outcome, not proof that execution is impossible.
A dropped operation enters quarantine; it retains nonce ownership and may later settle.
`replaced` is an attempt state, not a terminal logical-operation state.

### Transition effects

| Transition | Nonce ledger | Capacity | Store and notifications | Caller promise |
|---|---|---|---|---|
| Admission → reserved | Reserve one nonce | Acquire one operation lease | Create record, including operation ID | `send()` remains pending |
| Reserved → prepared | Retain reservation | Retain lease | Store validated intent, estimate, approved fees | Pending |
| Prepared → signed | Retain reservation | Retain lease | Store serialized bytes and computed hash before any network send | Pending |
| Signed → broadcast ambiguous | Commit attempt as possibly exposed | Retain lease | Register hash for reconciliation before invoking RPC | Pending during reconciliation budget |
| Ambiguous → accepted | Mark acceptance evidence | Retain lease | Record endpoint label; notify `submitted` once per operation | Resolve `send()` with `SubmissionRef` |
| Any broadcast → included | Record provisional consumption | Retain lease | Store receipt and inclusion hash; notify `included` | Confirmation wait remains pending |
| Included → final success/revert | Consume reservation permanently | Release exactly once | Store terminal result; notify `confirmed` or `reverted` | Resolve or reject confirmation wait |
| Signed/preparation → failed-before-broadcast | Release unexposed reservation | Release exactly once | Store typed failure; notify `submissionFailed` | Reject with definitely-not-submitted error |
| Broadcast → rejected | Release only with complete rejection evidence | Release exactly once | Store typed rejection | Reject with definitely-not-submitted error |
| Broadcast → dropped | Quarantine reservation; pause wallet | Release active lease; retain tracked capacity | Retain recovery record; notify unresolved `dropped` | Reject unresolved submission with unknown outcome; confirmation waits keep their own deadline (A7) |
| Replacement created | Same reservation owns both hashes | No additional lease | Append bounded attempt; keep watching previous hashes | Existing operation waits follow the family |
| Sibling attempt finalizes | Consume nonce once | No additional release | Mark other attempts replaced; emit replacement outcome | Return actual winning hash |

All internal mutations and promise settlement precede observer notifications.
A receipt discovered before `send()` resolves satisfies submission and settlement from stored state.
Waiting never depends on subscribing before a transient event fires.
Exactly-once bookkeeping applies per operation; it does not promise exactly-once application execution across process crashes.

### Coordinator implementation map

`lifecycle/chaincannon.ts` is the entry point. `send-pipeline.ts` runs admission, quote, gate acquisition, reservation, signing, checkpointing and broadcast in that order. `Operation` owns stage scopes, reservation cleanup, task ownership and the serial mutation queue. `sealed` prevents new work; `closed` prevents late local mutations after shutdown returns.

| Record phase | Transition owner under `packages/core/src/lifecycle/` | Lease, gate and nonce effects |
|---|---|---|
| `preparing` | `startOperation`, `send-pipeline.ts` | Hold active and tracked leases; no gate or nonce yet. |
| `prepared` | `prepareInitial`, `send-pipeline.ts` | Hold leases; quote outside the gate. A stale quote releases its gate and unbroadcast reservation before requoting. |
| `reserved` | `reserveAndSign`, `send-reservation.ts` | Hold leases and gate; immediately register reservation ownership before checking cancellation. Any failed handoff releases that exact reservation once. |
| `signed` | `checkpoint`, `broadcast.ts` | Hold leases, gate and reservation; store immutable bytes and await the application checkpoint. |
| `broadcast` (ambiguous) | `beforeInvoke`, `broadcast-callbacks.ts` | Commit exposure before wire invocation; retain leases and nonce ownership. |
| `broadcast` (accepted) | `accepted`, `settle-chain.ts` | Release gate; retain both lease capacities and nonce ownership while tracking. |
| `included` | `include`, `settle-chain.ts` | Record provisional nonce consumption; release gate and this operation's quarantine pause; retain tracked capacity. |
| `broadcast` after reorg | `reopen`, `settle-chain.ts` | Restore exposed nonce ownership; reinstate the owning quarantine pause if expired. |
| `final` | `applyObservation`, `settle-chain.ts` | Settle nonce once; release gate and all retained lease capacities; remove tracking and operation ownership. |
| `dropped` | `quarantine`, `settle-failure.ts` | Release active capacity and gate; retain tracked capacity and nonce; pause new allocation while same-operation repair continues. |
| `rejected` / `failed-before-broadcast` | `failOperation`, `settle-failure.ts` | Release nonce only with complete non-exposure evidence, then gate and both capacities. Failed nonce cleanup retains tracked ownership and a nonce-gap pause. |

`shutdown.ts` seals new work, queues settlement behind existing per-operation mutations, then joins owned tasks within one close deadline. An in-progress final settlement may finish before that deadline. At return, `closed` blocks late store transitions and notifications. A quarantined operation that never lands keeps drain open until `close.timeoutMs`; close returns `complete: false` with its recovery record in `unresolved`. Drain never converts missing confirmation into definite rejection.

The remaining lifecycle modules are `setup.ts` (configuration and initialization), `async-control.ts` (abortable awaits), `confirmation-waits.ts` (state/receipt waits), `repair.ts` (periodic repairs), `plugins.ts` (policies and funding), and `observers.ts` (owned immutable notifications and projections). Each module stays below 300 lines.

### Record contract

```ts
interface SubmissionRef {
  operationId: string;
  chainId: number;
  wallet: Address;
  nonce: number;
  hashes: readonly Hash[];
}
interface RecoveryRecord {
  ref: SubmissionRef;
  intent: PreparedIntent;
  attempts: readonly SignedAttempt[];
  state: "signed" | "broadcast" | "included" | "dropped";
}
```

`SignedAttempt` contains hash, serialized bytes, fee fields, creation metadata, and exposure evidence.
`PreparedIntent` contains immutable execution fields; `SubmissionRef` is a snapshot, not a mutable handle.
Public events carry operation ID, actual attempt hash, state revision, and immutable metadata.
Serialized transactions are available only in explicit recovery/checkpoint APIs, never routine logs or reports.

## 2. Nonce reservation ledger

### Interface and default implementation

Replace `NonceManager` with `NonceLedger`; provide `InMemoryNonceLedger`.
Parameter objects are defined during the contracts step, including reservation IDs and typed evidence.

```ts
interface NonceLedger {
  initialize(input: InitializeWallet): Promise<WalletNonceSnapshot>;
  reserve(input: ReserveNonce): Promise<NonceReservation>;
  commit(input: CommitAttempt): Promise<void>;
  recordBroadcastResult(input: RecordBroadcastResult): Promise<void>;
  releaseUnbroadcast(input: ReleaseUnbroadcast): Promise<void>;
  reconcile(input: ReconcileWallet): Promise<ReconciliationPlan>;
  markIncluded(input: IncludeReservation): Promise<void>;
  settle(input: SettleReservation): Promise<void>;
  quarantine(input: QuarantineReservation): Promise<void>;
  snapshot(input: WalletIdentity): WalletNonceSnapshot;
}
```

`WalletIdentity` is `{ chainId, address }`; `NonceReservation` adds `{ reservationId, operationId, nonce }`.
`commit` records possible exposure before network invocation; it does not assert RPC acceptance.
`recordBroadcastResult` preserves all previous acceptance/uncertainty evidence.
`releaseUnbroadcast` rejects with `UnsafeNonceReleaseError` if any attempt could have been accepted.
A definitive rejection may permit release only when every invoked attempt was definitively rejected.
`settle` requires canonical final receipt evidence supplied by the coordinator.
`reconcile` returns actions; it never overwrites outstanding reservations from an RPC counter.

Each wallet has one initialization promise and one serialized mutation queue.
Initialization failures clear that promise only after cleanup, allowing a later retry.
Concurrent reserve/reconcile/settle calls cannot overwrite one another.
No network request executes while holding a ledger mutation lock.
RPC snapshots carry a ledger revision; reconciliation applies them against current reservations, not the revision originally read.

### Allocation and gap repair

**DECISION:** reuse definitely unbroadcast nonces; do not generate automatic self-transfer fillers.
Fillers spend funds and introduce another operation that can fail or become ambiguous.

**DECISION:** permit only one initial preparation/broadcast sequence per wallet at a time.
That wallet’s gate opens after acceptance, definitive rejection, or quarantine.
Accepted transactions may accumulate across many nonces without waiting for mining.
Different wallets prepare and broadcast concurrently.

This ordering makes a released initial reservation the next reusable nonce.
No higher initial nonce can have been broadcast while that reservation was still unexposed.
The next eligible operation uses the released nonce before allocating a new one.
Queued operations do not receive nonce reservations until the wallet gate and admission lease are available.

If an earlier accepted nonce disappears after later nonces were accepted:
- Pause new operations on that wallet.
- Rebroadcast the earlier operation’s stored bytes, or replace that same operation at the same nonce.
- Prioritize the earliest unresolved nonce; do not reassign it to different calldata.
- Resume new allocation after positive acceptance evidence restores a contiguous known sequence.
- If repair cannot proceed within fee/policy limits, quarantine and expose a recovery record.

Initialization imports supplied recovery records before allowing allocation.
Compare healthy endpoints’ latest/pending counts; use their maximum pending count only as an observation.
If pending work exists without recovery records explaining it, reject initialization with `UnreconciledWalletError`.
If chain nonce advances past a known operation without a receipt for any known hash, quarantine with unknown reason `nonce-conflict` and pause that wallet with reason `nonce-conflict`.
A falling pending count never erases committed reservations.
Consumed reservations collapse into a nonce watermark; retain detailed history only within the result retention window.

## 3. Broadcast reconciliation

### Broadcast boundary

Compute `keccak256(serializedSignedTransaction)` locally using viem.
Decode and validate signed fields and sender against the reservation and prepared intent.
Malformed signatures, wrong chain IDs, changed nonces, or changed payloads fail before invocation.
Remove arbitrary signed-byte mutation through `beforeSend`.

Before each distinct signed attempt:
1. Store the attempt and register its hash with the coordinator.
2. Await the optional durable `beforeBroadcast(checkpoint)` control hook.
3. Check cancellation and lifecycle state again.
4. Commit possible exposure in the ledger.
5. Invoke the selected RPC with the exact stored bytes.

Checkpoint failure prevents that attempt’s invocation.
For a replacement, checkpoint failure does not erase uncertainty about previous attempts.
Checkpointed attempts from another process must be treated as potentially broadcast; only read-only receipt lookup is supported after restart.
Applications needing crash recovery persist every attempt checkpoint before allowing broadcast.

### Response rules

| Response | Action |
|---|---|
| Matching returned hash | Accepted; begin/continue tracking |
| Different or malformed hash | Mark endpoint faulty; reconcile the locally computed hash |
| `already known` | Treat exact submitted bytes as accepted; track their local hash |
| Timeout, connection reset, malformed body, HTTP failure | Possibly accepted; probe known hashes, then retry identical bytes elsewhere |
| `nonce too low` | Probe receipts across every family hash before pending-transaction fallback; preserve earlier acceptance, otherwise absence remains unresolved/conflict |
| Replacement underpriced for a known family | Preserve previous attempt; compute another bounded fee bump after reconciliation |
| Replacement underpriced without a known predecessor | Quarantine as unexplained nonce conflict; do not overwrite unknown work |
| Gas underpriced, intrinsic-gas rejection, insufficient funds | Definitive rejection only if no earlier attempt has uncertain/accepted exposure |
| `nonce too high` | Definitive refusal of this invocation; fail safely when nothing else may have been accepted, and schedule bounded earlier-gap reconciliation without resetting the allocator |
| Unsupported submission method | Quarantine endpoint capability and select another endpoint |

A later rejection never downgrades earlier uncertainty into “definitely not submitted,” or earlier acceptance into quarantine. Preserve family tracking and emit a diagnostic when a later accepted-family attempt is refused.
Null receipts or null transaction lookups are not proof of non-submission.
Add `getTransactionByHash` to `RpcClient` for positive mempool evidence.
Probe multiple eligible endpoints within a bounded reconciliation deadline; validate returned identities.

Every retry selects a client through `RpcExecutor`.
Prefer the wallet’s healthy pin initially; exclude the immediately failed endpoint when eligible alternatives exist (A9).
Read retries, estimation, fee requests, receipt polling, and broadcast share health accounting.
All endpoints must match the configured chain before becoming eligible.

**DECISION:** default broadcast budget is three invocations within 30 seconds, including reconciliation.
Retry configuration may shorten budgets or alter backoff; it cannot override outcome-safety rules.
When every endpoint is cooling down, wait abortably until eligibility or the operation deadline.
Do not silently force a cooled-down endpoint healthy.

### Caller errors and Kafka behavior

`SubmissionFailedError` has `outcome: "not-submitted"`, stage, category, operation ID, and optional reservation metadata.
`SubmissionUnknownError` has `outcome: "unknown"`, `ref`, recovery reason, and sanitized cause.
`TransactionRevertedError` has `outcome: "reverted"` and the final receipt.
Cancellation before invocation is definitely-not-submitted; cancellation after possible exposure is unknown.

On an unknown outcome, consumers persist the reference and reconcile that operation.
They must not issue a new logical mint merely because `send()` rejected.
A timeout does not authorize Kafka acknowledgment as successful or a new-nonce retry.
Application idempotency and durable checkpoints remain necessary across process crashes.

## 4. Fee freshness and replacement

### Fee representation and freshness

Use a discriminated union:

```ts
type FeeSpec =
  | { type: "auto" }
  | { type: "legacy"; gasPrice: bigint }
  | {
      type: "eip1559";
      maxFeePerGas: bigint;
      maxPriorityFeePerGas: bigint;
    };
```

Automatic selection reads the latest block’s `baseFeePerGas`.
Presence selects EIP-1559; absence selects legacy.
Failure of `eth_maxPriorityFeePerGas` alone must not imply a legacy chain.
EIP-1559 initial cap is `2 * baseFeePerGas + priorityFee`; legacy uses current `eth_gasPrice`.
Use a configured fallback tip or a validated gas-price-derived fallback when priority estimation is unsupported.

**DECISION:** fee quotes expire after two seconds or an observed new head, whichever comes first (A9 narrows the new-head rule for EIP-1559 quotes).
Coalesce concurrent refreshes; invalidate immediately after underpriced responses.
Never use initialization-time prices as an indefinite fallback.
A policy wait invalidates the quote before reevaluation.
Fee-query failure either retries another endpoint or fails preparation; it does not silently use stale fees.

### Same-nonce replacement

**DECISION:** default replacement starts after 30 seconds without inclusion, with at most three replacement attempts.
Use integer basis points: `ceil(old * 11250 / 10000)`, with a minimum increase of one wei.
For EIP-1559, bump both fee cap and priority cap; also satisfy the fresh base-fee requirement.
Compare against the largest previously exposed family fees, not merely the latest rejected attempt.
Apply a cumulative default ceiling of 2× the initial fee fields; expose configurable absolute caps.
If initial priority is zero, use at least one wei as its multiplier reference.

Reevaluate gas policy before signing every replacement.
Policy refusal leaves the previous attempt tracked; it never releases the nonce.
Policy waiting is abortable and bounded by the operation’s tracking deadline.
Replacement preserves execution fields and gas limit; changing the operation requires caller intervention.
Stop creating replacements once any family receipt is included.
Continue watching every exposed family hash because an earlier attempt may still win.

`maxGas` evaluates the exact proposed signed transaction, including replacement fees.
Rename its cost limit to `maxExecutionFeeWei`; it covers `gasLimit * feeCap`, not value or Base L1-data/operator fees.
Policy results may approve, reject, or defer; fee overrides must preserve the fee variant.
All overrides are revalidated before signing; caps cannot be bypassed by hook mutation.

### Gas estimate caching

**DECISION:** default to request coalescing without cross-block estimate reuse.
Optional caching uses chain ID, sender, destination, value, calldata digest, transaction type, and block identity.
Estimate with sender, destination, value, and calldata only; fee fields are omitted (fee-less estimation).
Caveats of fee-less estimation:

- Geth executes unpriced estimates with `BASEFEE = 0`, so contracts that read `block.basefee` or `tx.gasprice` can estimate differently from real execution.
- The sender's balance is checked against `value` at estimation time. A `value` above the balance fails estimation with insufficient funds and never reaches `autoFund`; fund the wallet before estimating.
Bound the cache to 1,024 entries and a two-second TTL, invalidated on head change.
Apply the gas buffer with ceiling bigint arithmetic.
Caller-supplied gas bypasses estimation but still passes policy validation.
Do not silently replace failed estimation with a generic 500,000-gas limit.

## 5. Confirmation tracking and memory

The tracker receives an RPC executor, clock, configuration, and an observation callback.
Its public internal contract is `start`, `track`, `untrack`, and `stop`; dependencies use one options object.
It has no access to admission leases or mutable nonce counters.

Block notifications are acceleration hints; periodic receipt sweeps are authoritative.
Use one non-overlapping sweep loop, bounded RPC concurrency, and abortable deadlines.
A slow sweep cannot start another sweep or duplicate work for the same hash.
Read failures rotate endpoints and retain pending state.
Within a sweep, block heights are read and processed concurrently, scan-found operations finalize before the per-hash fallbacks, and fallbacks run beside the scan; reads over the concurrency cap queue rather than fail. Each read attempt gets an equal share of the remaining deadline, so one hung endpoint cannot consume the failover budget, and a rate limit (including HTTP 429 with a JSON-RPC body) cools an endpoint for about a second, not the full failure cooldown.
Missing receipts, partial block-receipt batches, and receipt errors never produce successful confirmation.

At inclusion, validate transaction hash and retain receipt block number/hash/status.
At requested depth, refetch the receipt and the canonical block at its height.
Finalize only when the receipt still matches the operation and its block hash matches that canonical block.
A null receipt returns the operation to broadcast tracking.
A moved receipt updates inclusion and restarts the depth calculation.
A failed canonicality read leaves the operation included and retries later.
No deep-reorg monitoring occurs after finalization; `confirmations` means execution-chain depth, not L1 settlement.

**DECISION:** default tracking deadline is 120 seconds from first possible broadcast.
Replacement does not extend that deadline indefinitely.
Before expiration, run one final bounded family reconciliation.
If still unresolved, emit `dropped` with `outcome: "unknown"`, release admission, and quarantine the wallet.
A deadline reached while already included also produces an unresolved handoff, never premature success.
Per A3, background reconciliation and same-operation rebroadcast/fee bumps continue automatically for quarantined operations.

**DECISION:** defaults are 500 active operations, 1,000 total active-plus-quarantined operations, and 1,000 queued submissions.
The total unresolved-record budget is reserved at admission, so expiration always has room to quarantine.
Budget exhaustion rejects new admission with a typed capacity error; unsafe records are never silently evicted.
Final and definitely-not-submitted results are retained for `retentionTtlMs` (60 s), bounded by a `retentionMaxEntries` LRU (10,000).
At settlement, the store keeps the reference, outcome, minimal receipt, finality evidence needed to answer later lookups, and timings. It drops signed attempts, payloads, exposure history, and hash aliases. `getOperation()` then returns empty `attempts` and zero `broadcastInvocationCount`. Eviction removes the remaining retained record. Quarantined `dropped` records remain unresolved with full attempts for repair and `CloseResult.unresolved`.
Memory bounds apply during steady success, failure storms, and unique-calldata workloads.

`waitForConfirmation(ref, options)` first checks stored state atomically.
For an absent record, it polls receipts for the supplied hashes and applies the same canonicality/depth checks.
Read-only waiting does not reserve a nonce or authorize broadcast.
After restart, persisted references support read-only confirmation; importing recovery records and automatic replacement by a new process are out of scope.
Wait cancellation removes only that waiter; it does not cancel the transaction.
Waiters use per-operation deferreds, not one EventEmitter listener per transaction.

## 6. Admission, shutdown, observers, and plugins

### Admission and lifecycle

Lifecycle states are `new → initializing → open → closing → closed`, plus initialization failure returning to `new`.
One shared `initPromise` constructs dependencies and starts the tracker once.
Freeze configuration when initialization begins; unwind partially started resources on failure.
Reject duplicate wallet addresses and overlapping treasury/execution-wallet roles.

Admission atomically acquires an active slot, unresolved-record budget, and eligible wallet before yielding. The wallet gate is acquired only after quoting.
Select FIFO among eligible requests; a blocked fixed-wallet request must not block other wallets.
Queue entries are bounded, abortable, and have no nonce reservation.
Leases have an idempotent release operation.
General selection skips paused wallets. When every eligible wallet (or the pinned wallet) is held only by self-healing pauses (`funding`, `nonce-gap`, `quarantine`), the request queues and is admitted when a pause lifts, bounded by its admission deadline and signal; pause waiters use a separate queue, and each queue holds at most `maxQueuedSubmissions` (a resumed waiter stays in the pause queue, in order, until the capacity queue has room), so they never block grants to open wallets, and a waiter still paused at its deadline reports `DeadlineExceededError` with `pausedReason` (send category `"deadline"`). A `nonce-conflict` pause, an unknown pinned wallet, or closing fails fast.

### Shutdown

```ts
interface CloseOptions {
  mode?: "drain" | "cancel";
  timeoutMs?: number;
}
interface CloseResult {
  complete: boolean;
  unresolved: readonly RecoveryRecord[];
  cleanupErrors: readonly CleanupFailure[];
}
```

**DECISION:** `close()` defaults to drain with a 60-second deadline.
Concurrent closes share one promise; a closed instance cannot reopen.
Set `closing` synchronously, reject queued admission, and stop bench producers before releasing any leases.
Drain lets admitted work finish within the common deadline, including bounded replacements.
Cancel aborts unbroadcast preparation immediately and stops starting new broadcast attempts.
Neither mode claims to cancel an already exposed Ethereum transaction.

At deadline, close the broadcast gate, abort RPC/retry/sweep work, and hand unresolved records to `CloseResult`.
Outstanding confirmation waits reject with unknown-outcome errors containing their references.
Unbroadcast operations release reservations and reject as not submitted.
Stop and join tracker loops; perform plugin cleanup in reverse registration order within the deadline.
No final sweep may bypass requested depth.
After return, no new broadcast invocation, timer, or subscription may be started.
Previously invoked RPCs may still have propagated; their records remain in the returned manifest.
A non-cooperative signer may finish later, but its completion is observed and discarded behind the closed gate.

### Observer and plugin separation

Observers receive immutable notifications after bookkeeping; exceptions never enter the submission failure path.
Invoke each observer separately and attach rejection handlers to async returns.
Report failures through a nonrecursive diagnostic sink; failures in that sink are contained.
Use `submissionFailed` instead of Node’s special unhandled `error` event.
Protected bench hooks receive the same isolation.

Control hooks are awaited, abortable, and explicitly allowed to reject work.
`beforeSign` runs before final validation/policy evaluation; it cannot change wallet, nonce, or chain.
`beforeBroadcast` checkpoints immutable signed attempts and cannot change their bytes.

`autoFund` registers an awaited funding-recovery control hook, not an async error observer.
Funding runs through the same ledger/broadcast/reconciliation machinery using a dedicated treasury wallet.
Reserve one separate bounded maintenance slot so execution saturation cannot deadlock funding.
Coalesce top-ups per destination. Pause synchronously before gate release and retain ownership through the original retry disposition or successful nonce cleanup; unknown funding retains its late-result watcher.
Never reuse a treasury nonce after ambiguous funding.
Plugin cleanup unregisters hooks and settles or reports outstanding maintenance operations.
`maxGas` is installed before initialization and participates in every initial/replacement policy evaluation.

## 7. JSON-RPC client timeout

Wrap fetch, status handling, body consumption, parsing, and envelope validation in one abort deadline.
Clear the timeout only in the outer `finally`.
Combine operation cancellation with the per-request deadline.
Cancel unread bodies on early HTTP-error exits.
Validate response ID, result/error exclusivity, required field shapes, and returned hashes.
Use typed timeout, transport, malformed-response, and RPC-rejection errors.
For send methods, transport/body/parsing failures carry possible-exposure semantics.
For read methods, the executor may retry them without transaction-outcome implications.
Redact configured URL credentials from messages and nested causes; expose endpoint IDs and safe labels in stats.
Malformed WebSocket messages are contained; disconnect or stalled-head detection falls back to HTTP reads.

## 8. Deliberate public API changes

| Old | New |
|---|---|
| `send(tx): Promise<string>` | `send(tx, options): Promise<SubmissionRef>` |
| `sendAndWait(tx)` | Same name; resolves a final receipt event with operation ID and winning hash |
| `waitForConfirmation(hash, timeout)` | `waitForConfirmation(ref, { timeoutMs, signal })`; retained-result or receipt lookup |
| Recovery import/manual recover | Not supported in 0.1.0; read-only confirmation after restart and automatic same-process quarantine repair |
| `close(): Promise<void>` | `close({ mode, timeoutMs }): Promise<CloseResult>` |
| `confirmationTimeout` in seconds | `trackingTimeoutMs`; separate `waitTimeoutMs` default for caller waits |
| `confirmationPollInterval` | `confirmationPollIntervalMs` |
| `nonceHighMaxBlocks` | Remove; ordered ledger reconciliation replaces nonce-reset timing |
| `waitForConfirmation: false` | Remove; `send()` returns on acceptance while tracking always continues |
| `fetchReceipts: false` | Remove from reliable core; successful confirmation always requires a receipt |
| `maxInFlight` | Retain name; explicitly bounds admitted unresolved active operations |
| Unbounded waiting | `maxQueuedSubmissions`, `maxTrackedOperations`, admission signal/deadline |
| `UnsignedTransaction.nonce/chainId` | Remove from submission input; managed internally; runtime rejection if supplied |
| Flat optional fee fields | `fees: FeeSpec`; transaction type cannot change during replacement |
| `maxGasPrice` / `maxCostPerTx` | `maxFeePerGasWei` / `maxExecutionFeeWei` |
| `NonceManager.getNextNonce/reset/resync` | `NonceLedger` reservation/evidence contract; no public destructive reset |
| Arbitrary retry category policies | Bounded `broadcastRetry` and `replacement` options with fixed safety classification |
| Mutable component setters | `AdvancedChainCannonConfig` injection; public plugin policy/control registration before init |
| Mutable getters | Readonly snapshots; configuration arrays are defensively copied |
| `beforeSend` signed-byte transformation | Remove; immutable `beforeBroadcast` checkpoint hook |
| `afterSend` / `error` | `submitted` / `submissionFailed`; separate diagnostic observer failures |
| `gasBufferBps` | `gasLimitMultiplierBps`; `12000n` means 1.2x |
| Public `*AtMs` metadata / `runId` | Epoch `*AtEpochMs`; run IDs only in advanced logs/events |
| Root `clock`, `cancellation`, `components` | `AdvancedChainCannonConfig` accepted by `AdvancedChainCannon` only |
| `TransactionLogEntry.rpcUrl` | `endpointId` and credential-free `endpointLabel` |
| `DefaultWalletPool`, `WalletPool`, `WalletInput` exports | Remove unused parallel wallet-management API; retain `WalletSigner[]` |
| Positional tracker constructor | One typed options/dependencies object |

`UnsignedTransaction` becomes `TransactionRequest`; `WalletSigner.sign` receives `PreparedTransaction`.
`GasPolicy.evaluate` takes a named `GasEvaluation` object containing phase, proposed transaction, quote, and execution-fee bound.
`GasPolicyDecision` is a discriminated approve/reject/defer result; overrides are typed fee variants.
All numeric limits require finite validated values; counts are positive integers and nonces are safe integers.
No silent compatibility aliases are required before the first public release.
Document that custom signers must serialize supported EVM transactions; arbitrary smart-account execution is outside this contract.

### Protected hooks and bench compatibility

| Existing hook | Contract after change |
|---|---|
| `onTxSubmitted(entry, submitLatencyMs)` | Signature retained; fires once on first acceptance evidence |
| `onTxConfirmed(entry, event)` | Signature retained; final successful receipt only |
| `onTxReverted(entry, event)` | Signature retained; final reverted receipt only |
| `onTxFailed(ctx, category)` | Replace with `onTxFailed(entry, failure: SubmissionFailedError)` |
| `onTxDropped(entry)` | Replace with `onTxDropped(entry, failure: SubmissionUnknownError)` |
| `onChainAdvanced(event)` | Remove misleading name; replace with `onTxIncluded(entry, event)` |
| No replacement hook | Add `onTxReplaced(entry, event: ReplacementEvent)` |
| No ambiguity hook | Add `onTxUncertain(entry, failure: SubmissionUnknownError)` |
| `resetRunState()` | Bench-local metrics reset only; never replace core transaction state |
| `doClose()` | Replace extension point with `onClosing(context: CloseContext)`; core owns teardown |
| `doSend(tx, ctx)` / `buildContext()` | Replace bench access with `submitFactory({ factory, runId, signal })` |

`TransactionLogEntry` now describes one logical operation with bounded attempt metadata.
`submitFactory` selects/reserves first, invokes the factory once, then uses the same pipeline as `send()`.
Bench must delete its independent broadcast/recovery implementation.
`stop()` stops the current producer and drains that run; only `close()` tears down core/plugins.
Use a shared AbortController, not copied `{ value: running }` objects.
Bench counts operations separately from broadcast attempts and tracks unresolved outcomes explicitly.
Late reconciliation updates an operation’s outcome rather than double-counting dropped and confirmed.
**DECISION:** bench history defaults to 10,000 entries; reports expose truncation and support an external streaming sink.

## 9. Contracts, module boundaries, and validation

### Contracts

Component interfaces define named parameters/results and typed constructor dependencies. Shared contracts cover public configuration, request/result/events, errors, hooks, fee formulas, defaults, monotonic `Clock`, cancellation, and sanitized RPC evidence. Public extensions are exported from root; component injection, raw protocols, and bench hooks are exported from `/advanced`. Shared typed factories and fakes exercise these interfaces.

- `TransactionPreparer.quote` performs estimation and policy work outside the gate; `prepare` and `prepareReplacement` return validated signed attempts.
- `BroadcastEngine.broadcast` returns acceptance, definitive rejection, or unknown evidence; an accepted predecessor survives a later refusal.
- `RpcExecutor.read` and `send` enforce deadlines, endpoint selection, and health accounting.
- `ConfirmationTracker.track` registers a family and emits revision-qualified inclusion/finality/expiry observations.
- `TransactionStore.transition` performs revision-checked immutable replacement. Only the coordinator applies ledger/store/admission effects and publishes notifications.
- `AdmissionController` owns atomic capacity and wallet scheduling, including cancelable quote-refresh tickets.

### Module boundaries and required tests

| Module | Responsibility | Unit and Anvil coverage |
|---|---|---|
| Nonce ledger | Per-wallet initialization, reservation queues, evidence validation, reuse ordering, reconciliation, chain-qualified keys. No broadcast, admission, or treasury behavior. | Concurrent init/reserve/resync; rejection after ambiguity; safe reuse; stale observations; startup pending work; consumed-record pruning. Signer failure followed by reuse; earlier dropped nonce repair with later work queued. |
| RPC, preparation, and broadcast | Complete-body timeout, redaction, endpoint eligibility, fee freshness, estimate bounds, signature validation, hash probes, replacement construction. Never mutate store or release reservations. | Every classification row; partial bodies/hash mismatch; cooldown; exact-byte retries; bigint ceilings; legacy preservation; policy caps; bounded caches. Proxy drops acceptance response, already-known, automine-off bump, alternate endpoint, legacy signing. |
| Confirmation tracker | Periodic sweeps, receipt identity, canonical finalization, read failover, non-overlapping shutdown. Emit observations; never directly mutate ledger, admission, or store. | Partial batches, missing receipts, stalled reads, duplicate/stale observations, moved receipts, expiry without stop, bounded concurrency, stop during sweep, isolated diagnostics. Snapshot/revert, remine, mined revert, dropped transaction, reader outage. |
| Lifecycle, admission, and plugins | Serialized coordinator, store, atomic admission, waits, init/close, controls, funding and policies. Integrate component contracts without duplicate broadcast/nonce logic. | Burst admission, early confirmation, observer exceptions, close at await boundaries, concurrent close, quarantine capacity, retention eviction, plugin cleanup, funding deadlock prevention. Sustained multi-wallet sends, drain, cancel manifests, insufficient funds, treasury ambiguity. |
| Bench and public package | Producer lifecycle, bounded report history, credential-free reporting, public examples and package exports. No independent send/recovery implementation. | Complete accounting, consecutive runs, stop/close cancellation, replacement counted once, late settlement, truncation. Compile public consumers and examples; verify ESM/CJS exports and shared error identity. |

Additional regressions cover two queued operations while funding, definite nonce-too-high with bounded failed reconciliation, accepted predecessor plus rejected replacement/rebroadcast, receipt lookup across all family hashes, same-ID safe retry and stale callback ownership, and 200 queued operations with expired quotes. Test ticket cancellation and repair bypass separately.

### Validation order

Build core before bench typechecking; `pnpm check` and CI enforce this ordering from a clean `dist` state. Run unit/type checks, compiled examples, package export checks, and isolated Anvil acceptance tests. E2E fixtures use ephemeral local nodes and a fault-injecting proxy, without live providers. Replacement scenarios use automatic replacement or an explicit external sender, never a managed nonce override.

Synthetic sustained-load checks must keep records, aliases, estimates, and listeners within their configured bounds. Every admitted operation must be final, definitely not submitted, or represented by unresolved recovery state. Timeout, missing receipt, and shutdown never prove non-submission.

### Contract notes

The following contracts define implementation and extension behavior; section 0 takes precedence.

- **A1 ordering:** `admit` selects a wallet and reserves active/tracked capacity, then the factory and `beforeSign` run once, followed by `quote` outside the gate. `enterWallet` covers reserve/sign/broadcast only. A stale quote safely releases any unexposed reservation and yields the gate through a priority-preserving refresh ticket before requoting. `prepared` therefore precedes `reserved`, overriding the original diagram. Factory context deliberately has no nonce, RPC URL, or mutable signer.
- **Preparation:** `quote` resolves fees, estimation, policy overrides and policy deferral. `prepare` validates freshness and signs without RPC requoting or policy waits. `QuoteInput.replacement` and `PrepareReplacementInput` carry family/exposure context; replacements preserve every execution field and transaction type. A replacement policy may change fees but cannot change gas limit. `beforeSign` is not rerun for replacements.
- **A3 evidence bounds:** keep one `ExposureSummary` per signed hash, rather than an ever-growing invocation log. Counts saturate at `Number.MAX_SAFE_INTEGER`; uncertainty and acceptance are sticky. Retain only the current invocation and last completed evidence. Invocation IDs make repeated callbacks idempotent; serialized per-operation callbacks cannot reorder past a later invocation. Release requires no pending invocation, no uncertainty/acceptance, and rejection evidence for every invocation. Per-pass broadcast evidence is bounded by that pass's invocation budget.
- **A3 repair:** expiry is emitted once; the tracker keeps observing the family. Each repair pass gets a fresh bounded broadcast budget, but the operation's tracking deadline and cumulative distinct-replacement count never reset. The retained tracked lease permits same-operation repair through the wallet gate after active capacity is released. Pauses are owned by `(wallet, operationId, reason)`; clearing one cannot clear another. `NonceLedger.reopen` restores provisional inclusion to exposed/quarantined state after a reorg. Inclusion unpauses the owning operation; a subsequent reorg reinstates its pause if it had expired.
- **Maintenance capacity:** `maintenanceSlots` reserves both active and unresolved capacity separately from execution capacity. Pass `maxTrackedOperations + maintenanceSlots` to the store; admission enforces each partition. A quarantined funding operation retains its maintenance tracked slot. Funding uses `submitMaintenance`, then state-based `waitForConfirmation`; acceptance alone never means funded.
- **Duplicate IDs:** caller-supplied `SendOptions.operationId` is optional. `TransactionStore.create` replaces a retained definitely-not-submitted terminal record only after safe nonce cleanup; other retained IDs reject with `DuplicateOperationError`. Public send methods throw it directly with the existing signed `.ref` when available; it is absent before signing. It never authorizes retrying as a new operation. This is not durable idempotency: once retained terminal entries are evicted, applications must still deduplicate Kafka/business operations themselves.
- **Store ownership:** `transition` takes a full immutable next-state value and expected revision. It validates legal transitions, identity, immutable execution fields, sticky exposure and bounded attempts. It increments revision and timestamps itself. `waitForChange` atomically checks state/registers a waiter; pruning resolves existing change waiters before deleting their terminal records. Waiting on an already absent ID throws `OperationNotFoundError`; the coordinator then performs A2 receipt lookup.
- **Read-only confirmation:** `FinalReceiptEvent.revision` and `.latency` are null for references absent from this instance. Such waits perform no broadcast and create no reservation. Local monotonic timings cannot be reconstructed from a reference originating in another process.
- **Bench timing:** inclusion evidence carries the actual inclusion block's timestamp, never the later confirming head's timestamp. Final events expose submission, observed-inclusion, finality and end-to-end latency in milliseconds. Definitions are first invocation→first acceptance, first invocation→first observed inclusion, current canonical inclusion observation→finalization, and admission→finalization, respectively. Reorgs restart the finality interval. These use `Clock.now()`; epoch fields are metadata only. Bench uses observed-inclusion/finality metrics instead of the old chain/detection metrics.
- **Plugin contract:** synchronous registration returns optional cleanup; async work belongs in awaited controls. Cleanup receives `CloseContext`. Gas policies run in registration order, each override is revalidated, and all must approve; a reject fails and a defer causes a fresh quote outside the gate. Register/unregister of policies and controls is frozen at initialization; teardown may unregister its own registrations internally. Observers remain separately removable. `ChainCannonPlugin` receives `PluginContext` rather than mutable component setters.
- **Other deliberate API choices:** configuration requires explicit `chainId` and typed `rpcEndpoints`; treasury configuration is a signer, with funding amounts in `AutoFundOptions` using `Wei` suffixes. Signers receive `{ transaction, control }`. `on`/`off` remain chainable. No recovery import or constructor recovery records exist. `CloseResult.cleanupErrors` contains sanitized `CleanupFailure` data; no separate cleanup error class is exported.
- **Defaults added where unspecified:** admission timeout 120 s, preparation timeout 30 s, RPC reads at most 3 attempts, retry backoff 250 ms→5 s, startup poll 1 s, repair interval 5 s, gas limit multiplier 12,000 bps, cooldown cap 300 s. All defaults live in `src/defaults-constants.ts`; durations/deadlines use `Clock`. Admission timeout covers queue/gate waits; preparation timeout bounds factory/control/quote/sign work before exposure. Closing always shortens these budgets.
- **Fee arithmetic frozen:** ceiling division is `(n + d - 1n) / d` for nonnegative `n`, positive `d`; buffer uses `ceil(estimate * gasLimitMultiplierBps / 10000)`. Each bumped fee is at least `max(previous + 1n, ceil(previous * bumpBps / 10000))`, using the largest previously exposed family field. EIP-1559 cap also covers `2 * freshBaseFee + bumpedTip`; exceeding an absolute cap or policy limit produces `ReplacementLimitError`, never a silently clamped invalid bump. `eth_estimateGas` takes a block reference matching the cache key; changing heads invalidates entries.

Contract modules are grouped by responsibility under `src/interfaces`, with named values in `nonce-ledger-types.ts`, `rpc-types.ts`, `transaction-store-types.ts`, and lifecycle/public-event type modules. Defaults stay in `defaults-constants.ts`. Root exposes the public extension contract; `/advanced` exposes component protocols. Bench uses `AdvancedChainCannon.submitFactory` and protected hooks, with run metrics and report history but no independent nonce, broadcast, or recovery implementation.

Protected hooks: `onTxSubmitted(entry, latencyMs)`, `onTxConfirmed(entry, FinalReceiptEvent)`, `onTxReverted(entry, FinalReceiptEvent)` retain two arguments with typed event payloads. `onTxFailed(entry, SubmissionFailedError)` and `onTxDropped(entry, SubmissionUnknownError)` change payloads. `onTxIncluded(entry, IncludedEvent)` replaces `onChainAdvanced(event)`; `onTxReplaced` and `onTxUncertain` are added. `onClosing(CloseContext)` replaces `doClose`. `submitFactory(SubmitFactoryInput)` replaces bench's `doSend`/`buildContext`; `resetRunState` is bench-local only. Observer hooks may return promises that must be isolated; `onClosing` is awaited control flow.

Shared test support includes: `FakeClock`, `FakeRpcExecutor`, fixtures, and typed `vi.fn` component factories in `tests/support`. Unconfigured fake methods fail with `FakeContractError`; they are mocks, not default implementations. `tests/tsconfig.json` typechecks all unit tests, shared support, and the manual smoke script; the E2E tsconfig checks the Anvil suites separately. Changes to shared support must continue to satisfy the component interfaces.

Failure categories: `SubmissionFailure.category` now preserves typed RPC, nonce, paused, state, preparation and cleanup categories; unclassified errors use `unknown`. `WalletPausedError.category` is `paused`. The outcome discriminant remains authoritative: category `unknown` with `outcome: "not-submitted"` still means no possible exposure, while any possible exposure produces `SubmissionUnknownError`.

Broadcast callbacks are sequential under the frozen single-pending-invocation evidence model: await `beforeInvoke`, send, and await `onEvidence` before the next invocation. The coordinator rejects overlapping invocations before wire exposure and preserves late acceptance/uncertainty even after newer evidence. An interrupted invocation becomes uncertain before another repair pass. A6 `underpriced` invalidates fee quotes and schedules another capped same-nonce bump without declaring tracking expiry. Funding uses a separate tracking scope, followed by a fresh broadcast scope; all scopes remain bounded by cancellation and close.

If nonce release fails after a definite failure, the operation becomes cleanup-only before awaiting release. It retains nonce cleanup ownership and the wallet pause, but no maintenance pass may broadcast it after the caller receives `not-submitted`. Close reports failed cleanup in `cleanupErrors`; it does not reinterpret that definite failure as broadcast uncertainty.

### Public exports

`@chaincannon/core` now uses the reliable pipeline by default. Component factories are optional overrides on `AdvancedChainCannonConfig`.
The default graph is `InMemoryNonceLedger`, `DefaultRpcExecutor` over the body-bounded HTTP client,
`DefaultTransactionPreparer`, `DefaultBroadcastEngine`, `DefaultConfirmationTracker`,
`InMemoryTransactionStore`, `DefaultAdmissionController`, `DefaultCancellationFactory`, and `SystemClock`.
Legacy and `/internal` are removed. The private bench package subclasses `AdvancedChainCannon` from `/advanced`.
Root and `/plugins` share runtime chunks,
so typed error identity is preserved across ESM and CommonJS entry points.

| Entry | Export manifest |
|---|---|
| Root runtime | `ChainCannon`, `createEoaSigner`, `autoFund`, `maxGas`; `ReliabilityError`, `ConfigurationError`, `ConfigurationFrozenError`, `SubmissionFailedError`, `SubmissionUnknownError`, `TransactionRevertedError`, `InvalidTransactionError`, `UnsafeNonceReleaseError`, `UnreconciledWalletError`, `WalletPausedError`, `TrackedCapacityError`, `QueueCapacityError`, `WalletUnavailableError`, `QuoteExpiredError`, `RevisionConflictError`, `OperationNotFoundError`, `OperationCancelledError`, `DeadlineExceededError`, `RpcRequestError`, `DuplicateOperationError`, `LifecycleStateError`, `ReplacementLimitError` |
| Root options and contracts | `LifecycleApi`, `ChainCannonConfig`, `ControlHooks`, `BroadcastCheckpoint`, `BeforeSignInput`, `FundingRequest`, `FundingDecision`, `CloseContext`, `PluginCleanup`, `MaintenanceSubmission`, `OperationControl`, `SignTransactionInput`, `RpcEndpointOptions`, `BroadcastRetryOptions`, `EstimateCacheOptions`, `ReplacementOptions`, `WalletSigner`, `SendOptions`, `SendAndWaitOptions`, `WaitOptions`, `AutoFundOptions`, `ChainCannonPlugin`, `PluginContext`, `GasPolicy`, `GasEvaluation`, `GasPolicyDecision`, `GasSettlement`, `MaxGasOptions` |
| Root values and results | `Address`, `Hash`, `Hex`, `TransactionRequest`, `PreparedIntent`, `PreparedTransaction`, `FeeSpec`, `ResolvedFees`, `FeeQuote`, `SignedAttempt`, `SubmissionRef`, `SubmissionFailure`, `UnknownSubmission`, `CloseOptions`, `CloseResult`, `CleanupFailure`, `RecoveryRecord`, `LifecycleState`, `StartupPending`, `Receipt`, `FinalityEvidence`, `InclusionEvidence`, `ChainHead`, `EndpointIdentity`, `WalletIdentity`, `FailureCategory`, `UnknownReason`, `SanitizedCause`, `OperationPhase`, `OperationTiming`, `ReliabilityErrorCategory` |
| Root error details | `CancelledOperation`, `CapacityLimit`, `ConfigurationFailure`, `DeadlineExceeded`, `DuplicateOperation`, `ExpiredQuote`, `InvalidLifecycle`, `InvalidTransaction`, `PausedWallet`, `ReplacementLimit`, `ReservationErrorDetails`, `RevertedTransaction`, `RevisionConflict`, `RpcFailureKind`, `RpcRequestFailure`, `StartupNonceGap`, `UnavailableWallets` |
| Root events | `AttemptMetadata`, `TransactionLogEntry`, `EventIdentity`, `SubmittedEvent`, `IncludedEvent`, `FinalReceiptEvent`, `FinalReceiptLatency`, `ReplacementEvent`, `SubmissionFailedEvent`, `UnknownSubmissionEvent`, `DiagnosticEvent`, `LifecycleEventMap`, `LifecycleObserver` |
| `./advanced` runtime | `AdvancedChainCannon`, `InMemoryNonceLedger`, `DefaultRpcExecutor`, `DefaultTransactionPreparer`, `DefaultBroadcastEngine`, `DefaultConfirmationTracker`, `InMemoryTransactionStore`, `DefaultAdmissionController`, `DefaultCancellationFactory`, `SystemClock`, `MaxGasPolicy`, `WalletNotInitializedError` |
| `./advanced` contracts | Component interfaces/options/inputs/results for `NonceLedger`, `RpcExecutor`, `TransactionPreparer`, `BroadcastEngine`, `ConfirmationTracker`, `TransactionStore`, `AdmissionController`, `Clock`, cancellation; `AdvancedChainCannonConfig`, `ComponentFactories`, `WalletQuoteRefreshTicket`, `AdvancedTransactionLogEntry`, `AdvancedEventIdentity`, `AdvancedLifecycleEventMap`, `AdvancedLifecycleObserver`, and concrete advanced event types; ledger, RPC and store protocol types including `BroadcastEvidence`, `AttemptInvocation`, `ExposureSummary`, `ReconciliationPlan`, `OperationRecord`, `ConfirmationObservation`; preparation/signing/lifecycle value types, with component-side monotonic shapes named `InternalFeeQuote`, `InternalSignedAttempt`, `InternalInclusionEvidence`, `InternalFinalityEvidence`, `InternalOperationTiming`, `InternalRecoveryRecord` so no `/advanced` name shadows a root type; `LifecycleApi`, `FactoryContext`, `FactorySubmitter`, `TransactionFactory`, `SubmitFactoryInput`, `LifecycleHooks`, `ControlHooks`, `BeforeSignInput`, `BroadcastCheckpoint`, `FundingRequest`, `FundingDecision`, `CloseContext`, `MaintenanceSubmission`, `PluginCleanup`, `PluginRegistration` |
| `./plugins` | `autoFund`, `maxGas`, `AutoFundOptions`, `MaxGasOptions`; identical runtime values to root |

`TransactionLogEntry` remains in the root event export. For terminal `getOperation()` results, its `attempts` array is empty and `broadcastInvocationCount` is zero; any signed `ref`, phase, and timings remain available until retention eviction.

The root barrel uses explicit named exports only. `/advanced` is experimental and exempt from semver
guarantees during 0.x, including the component-injection contracts on `AdvancedChainCannonConfig`.
Root `ChainCannon` delegates to a private engine and exposes only constructor, `use`, `init`, `send`,
`sendAndWait`, `waitForConfirmation`, `close`, `state`, `getOperation`, `on` and `off`. Bench hooks,
`lifecycleHooks()`, `submitFactory()` and factory run IDs belong to `AdvancedChainCannon`.

`createEoaSigner(privateKey)` is the sole signer helper. Static `ChainCannon.wallet`, exported `wallet`
and `createRandomSigner` are removed. Signers expose address and signing, never key material.
`maxGas` accepts `MaxGasOptions`; custom policies use `gasPolicy` or `registerGasPolicy`.

`send()` and `sendAndWait()` reject only with `SubmissionFailedError` (definitely not submitted),
`SubmissionUnknownError` (possibly submitted, with its reference), `TransactionRevertedError`
(finalized revert with receipt evidence), or direct `DuplicateOperationError` (earlier operation retained,
with its signed `.ref` when available). A duplicate must never be treated as definitely not submitted. Pre-exposure errors are retained as the caller's cause;
provider errors are sanitized by the RPC adapter; stored failure records and observer notifications remain sanitized. Unexpected failures while waiting after
submission use unknown reason `tracking-error`. Invalid `sendAndWait` options are checked before sending.
Constructor, plugin, signer and direct method-option errors use `ConfigurationError`; transaction contents
still use `InvalidTransactionError`. A closed-instance send follows the same submission-error rule.

Replacement `bumpBps` must be at least `11_000n` (a 10% bump); `gasLimitMultiplierBps` must be at least `10_000n`.
Endpoints must be nonempty with unique IDs. Counts and durations are safe positive integers, with explicit
zero allowances for disabling replacements, queueing or result retention, and immediate close budgets.
`startupPending: "wait"` is the default. Lazy initialization can hold the first send up to
`trackingTimeoutMs`; services should `await cannon.init()` at boot.

The opt-in smoke command is `pnpm -C packages/core smoke`. Its portable launcher runs on Node 20.3.0+
with exported environment variables. On Node 20.6+ it also loads an optional package-local `.env`
with `--env-file`; Node 20.3–20.5 ignores the file with a notice. Configure `CHAINCANNON_RPC_URLS`,
`CHAINCANNON_PRIVATE_KEYS`, `CHAINCANNON_CHAIN_ID`, and optional `CHAINCANNON_TX_COUNT` (default 20).
It sends zero-value self-transfers across the configured wallets; these still spend gas. Chain 1 requires
`CHAINCANNON_ALLOW_MAINNET=1`. Output uses endpoint labels, aggregate outcomes/latencies and wallet nonces;
it never prints keys, URLs or raw provider failures. Running against an actual funded network is opt-in.

`TransactionLogEntry.broadcastInvocationCount` and `SubmittedEvent.broadcastInvocationCount` count
actual `eth_sendRawTransaction` transport handoffs, including repeated sends of the same signed hash.
They exclude nonce-exposure reservations cancelled before the wire call. Counts are monotonic; custom
RPC executors must call the optional synchronous `onInvoked` immediately before their transport call.
Bench reports this count separately from signed attempts. No chain-metadata getter is added.

Cleanup-only operations retry failed nonce release under their serial mutation queue. Success marks the
operation terminal, releases tracked capacity, and resumes its own `nonce-gap` pause. Tracking expiry
cannot quarantine cleanup-only work. Three consecutive maintenance sleep failures stop that loop with
diagnostics; a successful sleep resets the count, so a broken custom clock cannot spin indefinitely.

Acceptance expectations changed deliberately: dropping a hash does not authorize different calldata at its
nonce. Quarantine retains ownership; confirmation waits continue until late settlement or their own
caller deadline. Background repair can later confirm the same operation. Restart tests close the previous owner; `startupPending: "error"`
rejects immediately and `"wait"` waits for prior pending work to settle. The Anvil suite uses ephemeral
local nodes only, with no shared port, environment-selected network, skipped tests or expected failures.
Source examples and the guide, API reference, and READMEs describe the public API.
