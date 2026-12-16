<div align="center">
  <h1>ChainCannon</h1>
  <p><strong>Reliable high-throughput EVM transaction sending for production services.</strong></p>
  <p>
    <a href="docs/GUIDE.md">Guide</a> &middot;
    <a href="docs/API.md">API</a> &middot;
    <a href="docs/PLUGINS.md">Plugins</a> &middot;
    <a href="docs/EXAMPLES.md">Examples</a>
  </p>
  <p>
    <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" />
    <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.x-blue.svg" />
    <img alt="Node" src="https://img.shields.io/badge/node-20.3.0%2B-green.svg" />
  </p>
</div>

## Problem

Most blockchain apps send transactions one at a time. They sign, submit, wait for the block, and repeat. That caps each wallet at about one transaction per block. The app also has to handle the plumbing itself: nonces, flaky RPC endpoints, stuck transactions, confirmations and reorgs. That does not work for apps that need to send many transactions per second.

## How it works

ChainCannon sends the next transaction as soon as an RPC endpoint accepts the previous one. It does not wait for blocks. It spreads sends across a pool of wallets and a pool of RPC endpoints, and a background tracker follows every transaction to its receipt.

<p align="center">
  <img src="docs/assets/how-it-works.excalidraw.svg" alt="How ChainCannon sends: wallets pinned to healthy RPC endpoints, pipelined nonces in the mempool, one block with transactions from many wallets, and a tracker that confirms or fee-bumps" width="700" />
</p>

See [the Guide](docs/GUIDE.md) for a full walkthrough of each step.

## Features

- **Nonce pipelining.** Each wallet can have many transactions in flight. A wallet does not wait for its previous transaction to confirm.
- **Wallet pool.** Each send goes to the least-busy wallet that is not paused, or to a wallet you pin.
- **RPC pool with failover.** Endpoints are scored by success rate and latency. A failing endpoint is taken out for a cooldown and brought back gradually.
- **Fee bumping.** A stuck transaction is re-signed with a higher fee at the same nonce, so only one attempt can execute.
- **Reorg-aware confirmation.** A receipt counts only at the depth you configure, and only if its block is still on the canonical chain.
- **Typed outcomes.** A failed send tells you whether it was definitely not sent or may have been sent.
- **Plugins.** `autoFund` tops up wallets from a treasury, `maxGas` caps gas and fees, and you can write your own as one function.

Use ChainCannon when you need many independent transactions per second and batching, bundles or account abstraction are not an option.

## Install

```bash
pnpm add @chaincannon/core
```

Requires Node.js 20.3.0 or later. The only runtime dependency is [viem](https://viem.sh).

## Quick start

### Send-and-wait: scripts, migrations, one-off operations

Use this when you need to know a transaction landed before you move on. One wallet sends one transaction and waits for it to confirm. This is the simplest way to start.

To try it, use a throwaway wallet funded with Base Sepolia test ETH. Set `RPC_URL` to a Base Sepolia HTTPS endpoint and `PRIVATE_KEY` to the wallet's key, save the code as `send.mts`, and run `npx tsx send.mts`.

```typescript
import { ChainCannon, createEoaSigner } from "@chaincannon/core"

const cannon = new ChainCannon({
  chainId: 84532, // Base Sepolia
  rpcEndpoints: [{ endpointId: "primary", url: process.env.RPC_URL! }],
  wallets: [createEoaSigner(process.env.PRIVATE_KEY!)],
})

try {
  await cannon.init()
  const final = await cannon.sendAndWait({
    to: "0x000000000000000000000000000000000000dEaD",
    value: 1n,
  })
  console.log(`confirmed in block ${final.finality.receipt.blockNumber}`)
} finally {
  await cannon.close()
}
```

### Fire-and-forget: queue consumers and batch jobs

Use this when your app produces transactions faster than the chain confirms them. `send()` resolves as soon as an RPC endpoint accepts the transaction. ChainCannon tracks confirmations in the background and reports them as events.

A wallet is anything that implements `WalletSigner`: an address and a `sign()` method that returns a signed raw transaction. Use `createEoaSigner` for private keys, or wrap a KMS, HSM or custodial signing API such as Fireblocks or Turnkey. Multisigs and smart accounts are not supported.

```typescript
import { ChainCannon, createEoaSigner, type WalletSigner } from "@chaincannon/core"

// A custom signer backed by a KMS, HSM or custodial API
const kmsWallet: WalletSigner = {
  address: "0xYourWalletAddress",
  sign: ({ transaction, control }) =>
    mySigningService.signTransaction(transaction, { signal: control.signal }),
}

const cannon = new ChainCannon({
  chainId: 8453, // Base
  rpcEndpoints: [
    { endpointId: "primary", url: process.env.PRIMARY_RPC_URL! },
    { endpointId: "backup", url: process.env.BACKUP_RPC_URL! },
  ],
  wallets: [createEoaSigner(process.env.KEY_1!), createEoaSigner(process.env.KEY_2!), kmsWallet],
})

cannon.on("confirmed", (event) => markDone(event.operationId))
cannon.on("reverted", (event) => markFailed(event.operationId))
cannon.on("dropped", ({ failure }) => markUnknown(failure.ref))

try {
  await cannon.init()
  // Start every send at once. Sends beyond maxInFlight (500) wait in a queue of up to 1,000.
  const results = await Promise.allSettled(
    batch.map((item) => cannon.send({ to: "0xYourContract", data: item.data }, { operationId: item.id })),
  )
  results.forEach((result, i) => {
    // Log the error's name and code, not the raw error: its cause can include the RPC URL.
    if (result.status === "rejected") handleSendError(batch[i], result.reason)
  })
} finally {
  const closed = await cannon.close() // waits for in-flight transactions to settle
  for (const op of closed.unresolved) markUnknown(op.ref)
}
```

Check every send result. A `SubmissionFailedError` means nothing was sent, so you can retry with the same `operationId`. A `SubmissionUnknownError` means the transaction may have been sent; keep its `ref` and reconcile it instead of sending again. Past the queue limit, sends fail fast, so split larger batches or raise `maxQueuedSubmissions`. See [typed errors](packages/core/README.md#typed-errors).

Each wallet sends about one transaction per RPC round trip, so add wallets to go faster. On real networks we measured 1 to 2.4 transactions per second per wallet. In short runs targeting 25 transactions per second with 30 wallets, Base confirmed 1,000 of 1,000 transactions, Arbitrum One 500 of 500, and Polygon 450 of 450. Longer runs are not tested yet ([test report](docs/testing/real-network-dimension-2026-10.md)).

## Documentation

| Document | Description |
|---|---|
| [Package README](packages/core/README.md) | Concepts, configuration, outcomes, guarantees and non-guarantees, plugins |
| [Guide](docs/GUIDE.md) | How the send path works, full configuration reference, L2 tuning, troubleshooting |
| [API reference](docs/API.md) | Public `@chaincannon/core` API |
| [Plugins](docs/PLUGINS.md) | `autoFund`, `maxGas`, and custom plugins |
| [Examples](docs/EXAMPLES.md) | Compile-checked example sources, including a queue consumer |
| [Architecture](docs/ARCHITECTURE.md) | Internal design and data flow |
| [Reliability design](docs/design/reliability.md) | State machine and the reasoning behind each rule (for maintainers) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Run `pnpm check` and `pnpm check:docs` before opening a pull request.

## Repository layout

| Package | Status |
|---|---|
| [`@chaincannon/core`](packages/core) | Published to npm. The library described above. |
| [`@chaincannon/bench`](packages/bench) | Not published. The load-testing tool we use to test core on real chains. |

## License

MIT. See [LICENSE](LICENSE).
