# @chaincannon/core

[![npm](https://img.shields.io/npm/v/@chaincannon/core.svg)](https://www.npmjs.com/package/@chaincannon/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/yudikubota/chaincannon/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-20.3.0%2B-green.svg)](https://nodejs.org/)

Reliable EVM transaction sending for TypeScript. Nonce pipelining across many wallets, an RPC pool with health scoring and failover, fee bumping for stuck transactions, reorg-aware confirmation tracking, typed outcomes, and a plugin system. A wallet sends its next transaction without waiting for the previous one to confirm.

Use this package in services that send many transactions, such as a queue consumer minting NFTs. The [repository](https://github.com/yudikubota/chaincannon) also holds `@chaincannon/bench`, the load-testing tool we use on real chains. Only `@chaincannon/core` is published to npm.

---

## Install

```bash
pnpm add @chaincannon/core
# or
npm install @chaincannon/core
```

Requires Node.js 20.3.0 or later. The only runtime dependency is [viem](https://viem.sh). Some snippets below import helpers such as `parseEther` from viem; with pnpm, add it to your own dependencies too (`pnpm add viem`).

---

## Quickstart

Send one transaction and wait for it to confirm. To try it, use a throwaway wallet funded with Base Sepolia test ETH. Set `RPC_URL` to a Base Sepolia HTTPS endpoint and `PRIVATE_KEY` to the wallet's key, save the code as `send.mts`, and run `npx tsx send.mts`.

```typescript
import { ChainCannon, createEoaSigner } from "@chaincannon/core"

const cannon = new ChainCannon({
  chainId: 84532, // Base Sepolia
  rpcEndpoints: [{ endpointId: "primary", url: process.env.RPC_URL! }],
  wallets: [createEoaSigner(process.env.PRIVATE_KEY!)],
})

try {
  await cannon.init() // reads each wallet's nonce; call it at boot
  const final = await cannon.sendAndWait({
    to: "0x000000000000000000000000000000000000dEaD",
    value: 1n, // 1 wei
  })
  console.log(`Confirmed in block ${final.finality.receipt.blockNumber}`)
} finally {
  await cannon.close() // waits for in-flight work, up to 60 s by default
}
```

`createEoaSigner` takes a hex private key, with or without the `0x` prefix, and returns a `WalletSigner`.

Runnable version: [`docs/examples/src/01-quickstart.ts`](https://github.com/yudikubota/chaincannon/blob/main/docs/examples/src/01-quickstart.ts).

---

## Why ChainCannon

Most blockchain clients send one transaction at a time. They sign, submit, wait for the block, and repeat. That gives you about one transaction per block per wallet (about 12 s on Ethereum, about 2 s on most L2s).

ChainCannon separates submission from confirmation. Each wallet allocates nonces in sequence without waiting for blocks, many wallets send at the same time, and a background tracker follows every transaction to its receipt.

Sending at volume also means handling unreliable infrastructure. Free and paid RPC endpoints time out, rate-limit, return malformed responses, and drop transactions. A naive retry can send the same mint twice, or report a failure for a transaction that later lands. ChainCannon tracks what may have reached the network and never reports "not sent" unless it can prove it.

Key features:

- **Nonce pipelining.** Each wallet can have many transactions in flight. A nonce is reused only when no transaction with it could have been accepted, so no gaps form.
- **Wallet pool.** Each send goes to the unpaused wallet with the shortest expected wait, so wallets on slow endpoints take less of the load. You can also pin a send to one wallet.
- **RPC pool with health scoring.** Endpoints are scored by recent success rate and latency. A failing endpoint is taken out after two consecutive hard failures and brought back gradually. A 429 pauses only the kind of request that hit it.
- **Fee bumping.** A transaction not included after 30 s is re-signed with a higher fee at the same nonce. Only one attempt can execute.
- **Reorg-aware confirmation.** A receipt counts only once it is re-read at the requested depth and its block hash matches the canonical chain.
- **Typed outcomes.** A failed send tells you whether it was definitely not sent or may have been sent. You `instanceof`-check the error class instead of parsing messages.
- **Plugin system.** Built-in plugins fund wallets from a treasury and cap gas. Write your own with a single function.

---

## Core concepts

### Operation and attempt

An operation is one call to `send()` or `sendAndWait()`. It owns one wallet and one nonce for its whole life. An attempt is one signed transaction for that operation. A fee bump creates a new attempt at the same nonce, so at most one attempt of an operation can execute.

You can give each operation an `operationId`, such as a token ID or an order ID. ChainCannon rejects a second send with an ID it is still tracking.

### Quarantine

An operation that has no final receipt after `trackingTimeoutMs` (120 s by default) is quarantined. Its wallet stops taking new sends, and ChainCannon keeps rebroadcasting and fee-bumping that same operation until it settles. If it lands, you get a late `confirmed` or `reverted` event and the wallet resumes.

### WalletSigner

The `WalletSigner` interface has two fields:

```typescript
interface WalletSigner {
  readonly address: Address
  sign(input: { transaction: PreparedTransaction; control: OperationControl }): Promise<Hex>
}
```

Use `createEoaSigner(privateKey)` for EOA keys. For a KMS or HSM, implement the interface and return the signed transaction for exactly the `transaction` you receive. ChainCannon decodes the result and rejects it if the sender, nonce, or any field differs.

### Configuration

`ChainCannonConfig` is the only constructor argument. Important fields:

| Field | Default | Description |
|---|---|---|
| `chainId` | required | Chain every endpoint must serve. An endpoint that reports another chain ID is never used. |
| `rpcEndpoints` | required | One or more `{ endpointId, url }`. Several endpoints enable failover. |
| `wallets` | required | One or more signers with unique addresses. |
| `treasury` | none | Wallet that funds the others, used by `autoFund`. |
| `confirmations` | `1` | Block depth before a transaction counts as final. |
| `maxInFlight` | `500` | Operations from admission until settlement or quarantine. Extra sends queue. |
| `maxQueuedSubmissions` | `1000` | Queue size before `send` fails fast with category `"capacity"`. |
| `trackingTimeoutMs` | `120000` | Time from first broadcast to final receipt before the operation is quarantined. |
| `waitTimeoutMs` | `120000` | Default timeout for `sendAndWait` and `waitForConfirmation`. |
| `preparationTimeoutMs` | `30000` | Budget for quoting, waiting for the wallet, signing, and the checkpoint hook. |
| `rpcTimeoutMs` | `15000` | Timeout per RPC request. |
| `replacement` | see guide | Fee bump timing, size, count, and absolute caps. |
| `controlHooks` | `[]` | `beforeSign`, `beforeBroadcast`, and `onFundingRequired` hooks. |
| `gasPolicy` | none | Approves, rejects, or defers each transaction before it is signed. |
| `diagnostic` | none | Receives contained failures from observers, background repair, and cleanup. |

All durations are in milliseconds and all wei amounts are `bigint`. The full list with defaults is in the [configuration reference](https://github.com/yudikubota/chaincannon/blob/main/docs/GUIDE.md#configuration-reference).

### Events

```typescript
cannon.on("submitted", (event) => { /* first RPC acceptance */ })
cannon.on("confirmed", (event) => { /* final with status 1; event.late is true after quarantine */ })
cannon.on("reverted", (event) => { /* final with status 0 */ })
cannon.on("replaced", (event) => { /* fee bump sent, or another attempt won */ })
cannon.on("submissionFailed", ({ failure }) => { /* definitely not sent */ })
cannon.on("dropped", ({ failure }) => { /* quarantined: outcome unknown, repair continues */ })
```

`included`, `uncertain`, and `diagnostic` are also available. A throwing observer is reported to `diagnostic` and never affects a transaction. When each event fires: [Guide, Events](https://github.com/yudikubota/chaincannon/blob/main/docs/GUIDE.md#events).

---

## API reference

### `new ChainCannon(config)`

Validates and freezes the config. Does not connect to any RPC yet. Throws `ConfigurationError` with the field name for an invalid value.

### `cannon.init(): Promise<void>`

Checks each endpoint's chain ID, reads each wallet's nonce, and starts confirmation tracking. Call it at boot. A send calls it lazily if you don't, but then the first send can block for up to `trackingTimeoutMs` while a wallet waits for leftover transactions from another process.

### `cannon.send(request, options?): Promise<SubmissionRef>`

Resolves when an RPC accepts the transaction. Tracking continues in the background. The returned `SubmissionRef` holds the operation ID, wallet, nonce, and every attempt hash. Persist it if you need to reconcile later.

Options: `operationId` (your idempotency key), `wallet` (pin to one wallet), `signal` (abort), `admissionTimeoutMs`.

### `cannon.sendAndWait(request, options?): Promise<FinalReceiptEvent>`

Sends and waits until the transaction succeeds at the configured depth. `final.hash` is the attempt that executed, which may be a fee-bump replacement. `options.waitTimeoutMs` overrides the default wait for this call.

### `cannon.waitForConfirmation(ref, options?): Promise<FinalReceiptEvent>`

Waits for an operation you already sent. For a ref from a previous process, it looks up the receipts read-only and never broadcasts.

### `cannon.close(options?): Promise<CloseResult>`

Rejects new sends. In `"drain"` mode (the default), in-flight operations continue until they settle or `timeoutMs` passes. In `"cancel"` mode, operations not yet broadcast fail as not sent. `result.unresolved` lists every operation that may still execute.

### `cannon.use(plugin, options?): this`

Registers a plugin. Call it before `init()`. Chainable.

### `cannon.on(event, observer)` / `cannon.off(event, observer)`

Subscribe and unsubscribe from [events](#events).

### `cannon.getOperation(operationId)`

Returns a snapshot of the operation (phase, attempts, timings), or `undefined` once it is evicted after `retentionTtlMs` (60 s).

---

## Fire-and-forget with multiple wallets

```typescript
import { ChainCannon, createEoaSigner, type WalletSigner } from "@chaincannon/core"
import { encodeFunctionData } from "viem"

const myAbi = [
  { name: "mint", type: "function", inputs: [{ type: "uint256" }], outputs: [] },
] as const

// Custom signer for a KMS or HSM
const kmsWallet: WalletSigner = {
  address: "0xYourWalletAddress",
  sign: ({ transaction, control }) => kms.signEvmTransaction(transaction, { signal: control.signal }),
}

const cannon = new ChainCannon({
  chainId: 8453,
  rpcEndpoints: [
    { endpointId: "primary", url: process.env.PRIMARY_RPC_URL! },
    { endpointId: "backup", url: process.env.BACKUP_RPC_URL! },
  ],
  wallets: [
    kmsWallet,
    createEoaSigner(process.env.KEY_1!),
    createEoaSigner(process.env.KEY_2!),
  ],
})

cannon.on("confirmed", (event) => {
  console.log(`Confirmed ${event.hash} in block ${event.finality.receipt.blockNumber}`)
})
cannon.on("reverted", (event) => {
  console.warn(`Reverted ${event.hash} for ${event.operationId}`)
})
cannon.on("dropped", ({ failure }) => {
  console.warn(`Outcome unknown for ${failure.ref.operationId}; repair continues`)
})

try {
  await cannon.init()
  // Start every send at once; each resolves when an RPC accepts it.
  const tokenIds = [1n, 2n, 3n, 4n, 5n]
  const results = await Promise.allSettled(
    tokenIds.map((tokenId) =>
      cannon.send(
        { to: "0xYourContract", data: encodeFunctionData({ abi: myAbi, functionName: "mint", args: [tokenId] }) },
        { operationId: `mint-${tokenId}` },
      ),
    ),
  )
  results.forEach((result, i) => {
    // Log the error's name and code, not the raw error: its cause can include the RPC URL.
    if (result.status === "rejected") handleSendError(`mint-${tokenIds[i]}`, result.reason)
  })
} finally {
  const closed = await cannon.close()
  for (const op of closed.unresolved) await saveForReconciliation(op.ref)
}
```

Check every send result: see [typed errors](#typed-errors) for what each rejection means. Sends beyond `maxInFlight` wait in a queue. Past `maxQueuedSubmissions` they fail fast with category `"capacity"`.

A wallet signs and broadcasts one transaction at a time: it reserves the nonce, signs, and waits until an RPC accepts the transaction before it starts the next one. So one wallet sends about one transaction per RPC round trip. We measured 1 to 2.4 transactions per second per wallet on real networks, and under 1 on an endpoint with 800 ms round trips. To go faster, add wallets. In short runs targeting 25 transactions per second with 30 wallets, Base confirmed 1,000 of 1,000 transactions, Arbitrum One 500 of 500, and Polygon 450 of 450. Longer runs are not tested yet ([test report](https://github.com/yudikubota/chaincannon/blob/main/docs/testing/real-network-dimension-2026-10.md)).

---

## Queue consumers

A Kafka, SQS, or NestJS consumer that mints from messages has to avoid two failures: minting the same message twice, and losing track of a mint that may have landed. ChainCannon gives you the pieces; your database ties them together:

1. Call `await cannon.init()` before consuming messages (in NestJS, `onModuleInit`).
2. Use the business key as `operationId`. It ties the message, your database row, and the transaction together.
3. Persist `record.ref` in a `beforeBroadcast` hook. The hook runs before every signed attempt reaches an RPC, including fee bumps. If it throws, that attempt is not broadcast.
4. Acknowledge by outcome (see [typed errors](#typed-errors)). Retry the message after `SubmissionFailedError`. After `SubmissionUnknownError`, keep the row and let a reconciler resolve it.
5. On redelivery, if a row already exists, call `waitForConfirmation(ref)` instead of sending again.
6. On shutdown, stop fetching messages, call `close({ mode: "drain" })`, and mark every `result.unresolved[i].ref` as unknown.

```typescript
const cannon = new ChainCannon({
  chainId: 8453,
  rpcEndpoints,
  wallets,
  controlHooks: [
    {
      async beforeBroadcast({ record }) {
        await db.upsertSubmission(record.ref) // must be durable
      },
    },
  ],
})
```

A crash after the checkpoint can leave a hash that never appears on-chain. The example checks receipts at startup. In production, before you acknowledge a message whose outcome is unknown, hand it to a durable reconciler.

`operationId` protects against duplicates only while ChainCannon still holds the operation in memory. Across restarts and workers, your own store is the source of truth, and you need a policy for rows whose outcome stays unknown.

Full consumer with boot reconciliation: [`docs/examples/src/07-queue-consumer.ts`](https://github.com/yudikubota/chaincannon/blob/main/docs/examples/src/07-queue-consumer.ts).

---

## Subpath exports

| Import | Contents | Notes |
|---|---|---|
| `@chaincannon/core` | `ChainCannon`, `createEoaSigner`, plugins, error classes, public types | Public API. Follows semver. |
| `@chaincannon/core/plugins` | `autoFund`, `maxGas` and their option types | Public API. Same values as the root export. |
| `@chaincannon/core/advanced` | Component interfaces, default implementations, `AdvancedChainCannon` | Experimental. Can change in any 0.x release. |

---

## Plugins

A plugin is a function with the signature `ChainCannonPlugin<Options>`. It receives a plugin context and its options, registers hooks, gas policies, or observers, and may return a cleanup function. Register plugins with `cannon.use()` before `init()`.

### `maxGas`: enforce gas caps

Rejects any attempt, including fee bumps, above a gas limit, fee cap, or execution-fee cap.

```typescript
import { maxGas } from "@chaincannon/core/plugins"
import { parseEther, parseGwei } from "viem"

cannon.use(maxGas, {
  maxFeePerGasWei: parseGwei("5"), // reject if the fee cap exceeds 5 gwei
  maxExecutionFeeWei: parseEther("0.001"), // reject if gas limit x fee cap exceeds 0.001 ETH
})
```

`MaxGasOptions`:

| Field | Type | Rejects when |
|---|---|---|
| `maxGas` | `bigint` | The gas limit exceeds it. |
| `maxFeePerGasWei` | `bigint` | `maxFeePerGas` (or `gasPrice` for legacy) exceeds it. |
| `maxExecutionFeeWei` | `bigint` | `gasLimit x maxFeePerGas` exceeds it. This excludes `value` and the L1 data fee on Base and other OP-stack chains. |

A rejected first attempt fails the send with `SubmissionFailedError`, category `"policy"`, and nothing is sent. A rejected fee bump is not sent, and the operation keeps waiting on its earlier attempts.

### `autoFund`: top up wallets from a treasury

When an RPC rejects a send for insufficient funds, `autoFund` sends a top-up from the treasury, waits for it to confirm, and retries the original send once.

```typescript
import { autoFund } from "@chaincannon/core/plugins"
import { parseEther } from "viem"

const cannon = new ChainCannon({
  chainId: 8453,
  rpcEndpoints,
  wallets: [createEoaSigner(process.env.WORKER_KEY!)],
  treasury: createEoaSigner(process.env.TREASURY_KEY!), // must not also be in wallets
})

cannon.use(autoFund, {
  refundAmountWei: parseEther("0.01"), // top-up amount
  minTopUpWei: parseEther("0.001"), // lower bound on each top-up
})
```

`AutoFundOptions`:

| Field | Type | Description |
|---|---|---|
| `refundAmountWei` | `bigint` | Top-up amount. Must be positive. |
| `minTopUpWei` | `bigint` | Lower bound on each top-up amount, not a target balance. |
| `destinations` | `Address[]` | Optional allow-list of wallets that may be funded. |

While a top-up is pending, the wallet takes no new sends. The top-up goes through the same nonce and confirmation tracking as any other send. On Base and other OP-stack chains the required amount excludes the L1 data fee, so set `refundAmountWei` with margin.

### Writing a custom plugin

```typescript
import type { ChainCannonPlugin } from "@chaincannon/core"

interface MyOptions {
  label: string
}

export const myPlugin: ChainCannonPlugin<MyOptions> = (context, options) => {
  const unsubscribe = context.observe("confirmed", (event) => {
    console.log(`[${options?.label}] confirmed ${event.hash}`)
  })

  // Optional cleanup, run during close()
  return () => unsubscribe()
}

cannon.use(myPlugin, { label: "my-app" })
```

The context can also register control hooks and gas policies, send from the treasury, and wait for confirmations. See [Plugins](https://github.com/yudikubota/chaincannon/blob/main/docs/PLUGINS.md).

---

## Typed errors

`send()` and `sendAndWait()` reject with one of four errors. Each answers one question: could this transaction still execute?

| Error | Meaning | What to do |
|---|---|---|
| `SubmissionFailedError` | Definitely not sent. `error.category` says why (`"estimation"`, `"policy"`, `"capacity"`, `"rpc-rejected"`, ...). | Safe to retry with the same `operationId`. |
| `SubmissionUnknownError` | May have been sent. `error.ref` identifies it. | Do not send it again as a new transaction. Persist `error.ref` and reconcile with `waitForConfirmation(ref)`. ChainCannon keeps repairing it in the background. |
| `TransactionRevertedError` | Mined and reverted. The nonce is used. | Do not retry blindly; the call itself failed. The receipt is in `error.finality.receipt`. |
| `DuplicateOperationError` | This `operationId` belongs to an earlier operation that is still active or recently finished. | Keep the earlier record. Reconcile `error.ref` if present; otherwise retry the same ID later. |

```typescript
import {
  DuplicateOperationError,
  SubmissionFailedError,
  SubmissionUnknownError,
  TransactionRevertedError,
} from "@chaincannon/core"

try {
  await cannon.sendAndWait(request, { operationId: job.id })
} catch (error) {
  if (error instanceof SubmissionFailedError) await retryLater(job) // nothing was sent
  else if (error instanceof SubmissionUnknownError) await saveForReconciliation(error.ref)
  else if (error instanceof TransactionRevertedError) await markFailed(job, error.finality.receipt)
  else if (error instanceof DuplicateOperationError) await reconcileOrRetry(job, error.ref)
  else throw error
}
```

Other errors (capacity, paused wallet, deadline, RPC failure) arrive as the `cause` of a `SubmissionFailedError`. Methods outside the send path throw `ConfigurationError`, `ConfigurationFrozenError`, `LifecycleStateError`, or `UnreconciledWalletError`. Every error extends `ReliabilityError` and has `name`, `code`, `category`, and `cause`. The full list is in the [API reference](https://github.com/yudikubota/chaincannon/blob/main/docs/API.md#errors).

---

## Guarantees

- **At most one execution per operation.** An operation owns one wallet and one nonce. Fee bumps reuse that nonce with the same `to`, `data`, `value`, and gas limit, so only one attempt can ever execute.
- **No false "not sent".** ChainCannon releases a nonce for reuse only when no attempt with it could have been accepted. A timeout, a missing receipt, or a shutdown never counts as proof that a transaction was not sent.
- **Reorg-aware confirmation.** A receipt counts only after ChainCannon re-reads it at the requested depth and its block hash matches the canonical block at that height.
- **Self-repair.** A transaction that outlives `trackingTimeoutMs` is quarantined, not abandoned. Its wallet takes no new sends while ChainCannon keeps rebroadcasting and fee-bumping that same operation. If it lands, you get a late `confirmed` or `reverted` event and the wallet resumes.
- **Backpressure, not hot failures.** When every usable wallet is paused for a reason that clears on its own (funding, nonce-gap repair, quarantine repair), new sends wait in a queue, bounded by `admissionTimeoutMs` and your `signal`. A send that times out fails with category `"deadline"`, and nothing was sent.
- **Bounded memory.** In-flight operations, queued sends, quarantined operations, and retained results all have limits.
- **Endpoint labels without credentials.** ChainCannon's own logs, events, and error messages show RPC endpoints only as `protocol://host`, and it rejects URLs that contain `user:pass@`. An error's `cause` can still hold the original exception, so log structured outcomes rather than raw causes.

---

## Non-guarantees (0.1)

- **One wallet, one process.** Nonce state lives in process memory. Two processes sharing a wallet will collide, so give each instance its own wallets.
- **No durable crash recovery** beyond the `beforeBroadcast` checkpoint hook. After a restart, ChainCannon does not rebroadcast or fee-bump the previous process's transactions. `waitForConfirmation(ref)` looks up their receipts read-only.
- **Leftover transactions at startup.** If a wallet has pending transactions from a previous process, `init()` waits up to `trackingTimeoutMs` for them to mine, then fails with `UnreconciledWalletError`. With `startupPending: "error"` it fails immediately. It never sends filler transactions.
- **`operationId` is not durable idempotency.** ChainCannon protects an ID while it tracks the operation and for `retentionTtlMs` (60 s) after it finishes. After a definite "not sent" failure, a retry may reuse the ID. Deduplicate business operations in your own store.
- **Fee caps cover execution only.** `maxExecutionFeeWei` bounds `gasLimit x maxFeePerGas`. It excludes `value` and the L1 data fee that Base and other OP-stack chains charge on top.
- **`confirmations` counts blocks on the execution chain,** not L1 finality.
- **Standard signed transactions only** (legacy or EIP-1559). Smart accounts and ERC-4337 are out of scope.

---

## Default implementations

Every component has a default that `ChainCannon` wires for you. Import them from `@chaincannon/core/advanced` only to replace, wrap, or inspect one:

| Export | Interface it implements |
|---|---|
| `InMemoryNonceLedger` | `NonceLedger` |
| `DefaultRpcExecutor` | `RpcExecutor` |
| `DefaultTransactionPreparer` | `TransactionPreparer` |
| `DefaultBroadcastEngine` | `BroadcastEngine` |
| `DefaultConfirmationTracker` | `ConfirmationTracker` |
| `InMemoryTransactionStore` | `TransactionStore` |
| `DefaultAdmissionController` | `AdmissionController` |
| `MaxGasPolicy` | `GasPolicy` |

---

## Architecture

The package separates extension points (interfaces) from default implementations. `ChainCannon` is a thin wrapper around `AdvancedChainCannon`, which exposes protected hooks (`onTxSubmitted`, `onTxConfirmed`, `onTxReverted`, `onTxFailed`, `onTxDropped`, and others). `@chaincannon/bench` overrides them to collect metrics without touching the send path.

See [Architecture](https://github.com/yudikubota/chaincannon/blob/main/docs/ARCHITECTURE.md) for the internal design and [Reliability design](https://github.com/yudikubota/chaincannon/blob/main/docs/design/reliability.md) for the state machine and the reasoning behind each rule.

---

## Requirements

- Node.js 20.3.0 or later
- TypeScript 5.x (strict mode recommended)

---

## License

MIT. See [LICENSE](https://github.com/yudikubota/chaincannon/blob/main/LICENSE).

## Author

[Yudi Kubota](https://github.com/yudikubota)
