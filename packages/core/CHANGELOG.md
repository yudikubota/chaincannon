# Changelog

All notable changes to `@chaincannon/core` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The experimental `@chaincannon/core/advanced` subpath may change in any 0.x release.

## [0.2.0] - 2026-12-16

### Changed

- **Breaking:** requires Node.js 22 or later. Node.js 20 reached end of life in April 2026. The API is unchanged from 0.1.0.

## [0.1.0] - 2026-12-15

First public release. Requires Node.js 20.3.0 or later. The only runtime dependency is `viem`.

### Added

- `ChainCannon` with `init`, `send`, `sendAndWait`, `waitForConfirmation`, `close`, `getOperation`, `use`, `on` and `off`.
- Nonce pipelining: each wallet can have many transactions in flight. A nonce is reused only when no transaction with it could have been accepted.
- Wallet pool: each send goes to the unpaused wallet with the shortest expected wait, or to a wallet pinned with `SendOptions.wallet`.
- RPC pool: chain ID checks, per-request timeouts, failover across endpoints, health scoring by success rate and latency, cooldown after repeated failures, and rate-limit pauses that affect only the kind of request that hit them.
- Automatic EIP-1559 or legacy fees and gas estimation, with a configurable gas limit multiplier.
- Fee bumping at the same nonce after `replacement.afterMs`, within the count and absolute caps you set.
- Confirmation tracking at a configurable depth, with canonical block-hash checks and reorg handling.
- Quarantine: an operation that misses `trackingTimeoutMs` pauses its wallet while ChainCannon keeps rebroadcasting and fee-bumping it. A late `confirmed` or `reverted` event resumes the wallet.
- Admission control: `maxInFlight`, `maxTrackedOperations`, and a bounded queue with `maxQueuedSubmissions` and `admissionTimeoutMs`.
- Typed send errors: `SubmissionFailedError` (definitely not sent), `SubmissionUnknownError` (may have been sent; carries a `SubmissionRef` to reconcile), `TransactionRevertedError` and `DuplicateOperationError`.
- Lifecycle events: `submitted`, `included`, `confirmed`, `reverted`, `replaced`, `submissionFailed`, `uncertain`, `dropped` and `diagnostic`. A throwing observer never affects a transaction.
- Control hooks: `beforeSign`, `beforeBroadcast` (a durable checkpoint before every attempt is broadcast) and `onFundingRequired`.
- Startup reconciliation with `startupPending: "wait"` (default) or `"error"`.
- Graceful shutdown with `close({ mode: "drain" | "cancel", timeoutMs })`, which lists every operation that may still execute.
- `createEoaSigner(privateKey)` and the `WalletSigner` interface for KMS, HSM or custodial signers. ChainCannon decodes signed bytes and rejects any that differ from the prepared transaction.
- Plugins, also exported from `@chaincannon/core/plugins`: `maxGas` caps gas and fees on every attempt, and `autoFund` tops up a wallet from a treasury and retries once.
- `GasPolicy` interface to approve, reject or defer each transaction before signing.
- `@chaincannon/core/advanced` (experimental): component interfaces, default implementations and `AdvancedChainCannon`.
- ESM and CommonJS builds.
- Endpoint labels without credentials: ChainCannon's own logs, events and error messages show RPC endpoints as `protocol://host`.

### Known limitations

- One process must own each wallet. Nonce state lives in memory.
- No durable crash recovery beyond the `beforeBroadcast` hook and read-only `waitForConfirmation(ref)`. A new process does not rebroadcast or fee-bump the previous process's transactions.
- `maxExecutionFeeWei` excludes `value` and the L1 data fee on OP-stack chains such as Base.
- The default RPC transport requires HTTP(S) endpoints. A custom RPC executor from `@chaincannon/core/advanced` can support WebSocket endpoints.

[0.2.0]: https://github.com/yudikubota/chaincannon/releases/tag/v0.2.0
[0.1.0]: https://github.com/yudikubota/chaincannon/releases/tag/v0.1.0
