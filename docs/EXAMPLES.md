# Examples

Every example in [`docs/examples/src`](examples/src) is typechecked against the real exports by `pnpm check:docs`. Each file exports `main()` and runs it when executed directly.

## Running

The defaults target a local [Anvil](https://getfoundry.sh) node with throwaway keys. You need the development setup from [CONTRIBUTING](../CONTRIBUTING.md#get-started): Node.js 22.18+ or 24.11+, pnpm through Corepack, and Foundry for `anvil` and `cast`. From a fresh clone, install and build first, then start Anvil and fund the example wallets:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
anvil &
# Fund the default example keys (0x11...11, 0x22...22, 0x33...33):
for key in 1 2 3; do
  address=$(cast wallet address --private-key "0x$(printf "$key%.0s" {1..64})")
  cast rpc anvil_setBalance "$address" 0x3635C9ADC5DEA00000 > /dev/null
done
pnpm exec tsx docs/examples/src/01-quickstart.ts
```

Against a real network, set environment variables instead:

| Variable | Used by | Default |
|---|---|---|
| `CHAIN_ID` | all | `31337` |
| `RPC_URLS` | all except 02 (comma-separated, one endpoint each) | `http://127.0.0.1:8545` |
| `PRIMARY_RPC_URL`, `BACKUP_RPC_URL` | 02 | local Anvil |
| `PRIVATE_KEY` | 01, 04, 05, 06 | `0x11...11` |
| `KEY_1`, `KEY_2`, `KEY_3` | 02, 07 | `0x11...11`, `0x22...22`, `0x33...33` |
| `WORKER_KEY`, `TREASURY_KEY` | 03 | `0x22...22`, `0x11...11` |
| `RECIPIENT` | all | `0x...dEaD` |
| `MINT_CONTRACT` | 07 | `RECIPIENT` (the calls then go to a plain address and mint nothing; set a deployed contract to really mint) |

Shared setup: [`shared.ts`](examples/src/shared.ts).

## Index

| File | Shows |
|---|---|
| [`01-quickstart.ts`](examples/src/01-quickstart.ts) | `init`, `send`, `waitForConfirmation`, `sendAndWait`, `close` |
| [`02-multi-wallet.ts`](examples/src/02-multi-wallet.ts) | Two RPC endpoints, three wallets, events, `diagnostic`, tallying confirmed, reverted, not-sent, and unknown outcomes |
| [`03-auto-fund-plugin.ts`](examples/src/03-auto-fund-plugin.ts) | Treasury top-ups on insufficient funds |
| [`04-custom-gas-policy.ts`](examples/src/04-custom-gas-policy.ts) | Gas caps: `maxGas`, replacement caps, and a policy that defers until fees drop |
| [`05-graceful-shutdown.ts`](examples/src/05-graceful-shutdown.ts) | SIGINT/SIGTERM, abortable sends, `close({ mode: "drain" })`, reading the `CloseResult` manifest |
| [`06-custom-plugin.ts`](examples/src/06-custom-plugin.ts) | A plugin that observes outcomes and reports at close |
| [`07-queue-consumer.ts`](examples/src/07-queue-consumer.ts) | Queue consumer: checkpoint hook, ack by outcome, redelivery, boot reconciliation, shutdown |

## Queue consumer

[`07-queue-consumer.ts`](examples/src/07-queue-consumer.ts) is the reference for Kafka, SQS, or NestJS workers. It is framework-free: `handleMessage` returns `"ack"` or `"retry"`, and you plug in your own `SubmissionStore`.

```ts
const store = new PostgresSubmissionStore(pool); // your implementation of SubmissionStore
const cannon = createCannon(store); // checkpoint hook + confirmed/reverted/dropped observers
await boot(cannon, store); // init() + reconcile refs left by the previous process

consumer.on("message", async (message) => {
  const decision = await handleMessage(cannon, store, parse(message));
  if (decision === "ack") await consumer.commit(message);
});

process.once("SIGTERM", async () => {
  await consumer.stop(); // stop fetching first
  await shutdown(cannon, store); // drain, then mark close.unresolved as unknown
});
```

What `handleMessage` does with each outcome:

| Outcome | Store | Message |
|---|---|---|
| Row already exists (redelivery) | Await `waitForConfirmation(ref)` unless already final | Ack on final/unknown; remove and retry on `SubmissionFailedError` |
| `send` resolves | `submitted` | Ack |
| `SubmissionFailedError` | Row removed | Retry: nothing was sent |
| `DuplicateOperationError` | Preserve the earlier row; checkpoint and await reconciliation of `error.ref` if present | A confirmed/reverted or durably unknown result may be acked. A definite failure removes the row and returns retry. Without a ref, retry the same ID later. |
| `SubmissionUnknownError` | `unknown` | Ack: the reconciler owns it |
| Later `confirmed` / `reverted` / `dropped` events | `confirmed` / `reverted` / `unknown` | |

Boot reconciliation preserves a definitely-failed checkpoint row because boot cannot request queue redelivery. The message handler removes it only when returning `"retry"` to the queue. Unknown outcomes are never removed. A custom background reconciler must durably enqueue a retry before deleting a definitely-failed row.

The store must merge hashes on every `checkpoint` call, because each fee bump adds one and the winning hash is needed to find the receipt after a restart.

## Gas cap

From [`04-custom-gas-policy.ts`](examples/src/04-custom-gas-policy.ts):

```ts
cannon.use(maxGas, {
  maxGas: 300_000n,
  maxFeePerGasWei: MAX_FEE_PER_GAS,
  maxExecutionFeeWei: 300_000n * MAX_FEE_PER_GAS, // excludes value and the OP-stack L1 data fee
});
```

A rejected initial attempt fails with `SubmissionFailedError`, category `"policy"`. A rejected fee bump is skipped and the operation keeps its existing attempts. See [PLUGINS.md](PLUGINS.md#maxgas).

## Multi-RPC

From [`02-multi-wallet.ts`](examples/src/02-multi-wallet.ts):

```ts
rpcEndpoints: [
  { endpointId: "primary", url: process.env.PRIMARY_RPC_URL ?? local },
  { endpointId: "backup", url: process.env.BACKUP_RPC_URL ?? local },
],
```

Each wallet is pinned to one healthy endpoint and moves when it fails; failed endpoints cool down with exponential backoff. See [GUIDE.md#rpc-failover](GUIDE.md#rpc-failover).

## Graceful shutdown

From [`05-graceful-shutdown.ts`](examples/src/05-graceful-shutdown.ts):

```ts
const result = await cannon.close({ mode: "drain", timeoutMs: 30_000 });
for (const record of result.unresolved) {
  // May still execute: persist record.ref and reconcile later. Never re-send as new.
}
for (const failure of result.cleanupErrors) {
  console.warn(`cleanup failed in ${failure.component}: ${failure.cause.message}`);
}
```
