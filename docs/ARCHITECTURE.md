# Architecture

A map from the send path to the code, for contributors. The rules themselves (state machine, transition table, broadcast response rules, fee formulas) live in [design/reliability.md](design/reliability.md); section 0 of that document overrides later sections.

## Components

```mermaid
flowchart LR
    App[Your code] --> CC[ChainCannon<br/>public facade]
    CC --> Engine[AdvancedChainCannon<br/>lifecycle coordinator]
    Engine --> Admission[AdmissionController<br/>capacity, wallet gate, pauses]
    Engine --> Preparer[TransactionPreparer<br/>fees, gas, policies, signing]
    Engine --> Ledger[NonceLedger<br/>reservations, exposure]
    Engine --> Broadcaster[BroadcastEngine<br/>retries, classification]
    Engine --> Tracker[ConfirmationTracker<br/>receipt sweeps, finality]
    Engine --> Store[TransactionStore<br/>operation records]
    Engine --> Plugins[Plugins<br/>hooks, policies, observers]
    Preparer --> RPC[RpcExecutor<br/>pinning, health, timeouts]
    Broadcaster --> RPC
    Tracker --> RPC
    Ledger --> RPC
    RPC --> Endpoints[(RPC endpoints)]
    Tracker -. observations .-> Engine
    Engine -. events .-> App
```

Each box below the coordinator is an interface in `packages/core/src/interfaces/` with a default in `packages/core/src/defaults/`. All of them can be replaced through `AdvancedChainCannonConfig.components` (experimental, see [API.md](API.md#advanced-subpath)).

Ground rules that every module follows:

- The coordinator is the only writer of operation state. Components return results and observations; they never release capacity or rewrite nonce state themselves.
- Mutations for one operation run on a serial queue. Notifications fire only after bookkeeping is done, so a waiter never misses an outcome.
- No network call runs while holding a ledger lock.
- Deadlines, cooldowns, and latencies use the injected monotonic `Clock`. Epoch time is metadata only.
- Wei, gas, and basis-point arithmetic uses `bigint`.

## Send path to modules

Lifecycle modules are under `packages/core/src/lifecycle/`.

| Step | Lifecycle module | Component call |
|---|---|---|
| Admission: in-flight slot, wallet choice | `send-pipeline.ts` (`startOperation`) | `AdmissionController.admit` |
| Build request, `beforeSign` hooks | `send-pipeline.ts` (`prepareAndBroadcast`) | Control hooks |
| Quote fees, estimate gas, run policies (outside the gate) | `send-pipeline.ts` (`prepareInitial`), `plugins.ts` (policy chain) | `TransactionPreparer.quote` |
| Reconcile a refused future nonce | `nonce-gap.ts` | Bounded nonce reads, `NonceLedger.reconcile`, earlier repair scheduling |
| Enter the wallet gate | `send-pipeline.ts` (`enterGate`) | `AdmissionController.enterWallet` |
| Reserve a nonce | `send-reservation.ts` (`reserveAndSign`) | `NonceLedger.reserve` |
| Sign and validate | `send-reservation.ts` (`reserveAndSign`) | `TransactionPreparer.prepare` -> `WalletSigner.sign` |
| Checkpoint | `broadcast.ts` (`checkpoint`) | `beforeBroadcast` hooks |
| Broadcast, recording exposure before each invocation | `broadcast.ts` (`broadcastAttempt`), `broadcast-callbacks.ts` (exposure callbacks) | `BroadcastEngine.broadcast` -> `RpcExecutor.send`; `NonceLedger.commit` |
| Insufficient funds -> top-up -> retry once | `send-pipeline.ts`, `plugins.ts` (`fundOperation`), `funding-watch.ts` | `onFundingRequired` hooks |
| Acceptance, inclusion, reorg, finality | `settle-chain.ts` | `ConfirmationTracker` observations; `NonceLedger.markIncluded` / `settle` |
| Definite failure or rejection | `settle-failure.ts` (`failOperation`) | `NonceLedger.releaseUnbroadcast` |
| Quarantine | `settle-failure.ts` (`quarantine`) | `NonceLedger.quarantine`, `AdmissionController.pause` |
| Rebroadcast, fee bump, retention pruning | `repair.ts` (`maintenanceLoop`) | `TransactionPreparer.prepareReplacement`, `BroadcastEngine.broadcast` |
| Caller waits, read-only receipt lookups | `confirmation-waits.ts` | `TransactionStore.waitForChange`, `ConfirmationTracker.track` |
| Events and diagnostics | `observers.ts` | |
| Config resolution, component wiring, wallet init | `setup.ts`, `advanced-initialize.ts` | `NonceLedger.initialize` |
| Close | `shutdown.ts` | Every component's `stop` / `close`, plugin cleanups |

The record phase each step produces, and which leases, gates, and nonce effects it holds, is in the [coordinator implementation map](design/reliability.md#coordinator-implementation-map) and the [transition effects table](design/reliability.md#transition-effects).

## Source layout

```text
packages/core/src/
  index.ts              root exports (semver)
  advanced.ts           /advanced exports (experimental)
  plugins/              maxGas, autoFund; /plugins entry
  lifecycle/            coordinator: send pipeline, settlement, repair, waits, shutdown
  interfaces/           component contracts
  defaults/             default component implementations
  error-*.ts            typed errors
  *-types.ts            shared value types
  reliability-config.ts ChainCannonConfig
  advanced-config.ts    AdvancedChainCannonConfig; component injection
  config-validation.ts  constructor validation
  defaults-constants.ts every default value
packages/bench/         private load-testing harness built on /advanced; not published
docs/examples/          compile-checked examples (pnpm check:docs)
```

Files stay under 300 lines; split before adding.

## Tests

| Suite | Command | What it covers |
|---|---|---|
| Unit | `pnpm -C packages/core test` | Every component against fakes in `tests/support` |
| End to end | `pnpm -C packages/core test:e2e` | Real Anvil nodes plus an in-process fault-injecting proxy: dropped transactions, fee bumps, RPC failover, network faults, restarts with pending work, shutdown manifests, volume. Needs Foundry (`anvil`, `forge`). |
| Smoke | `pnpm -C packages/core smoke` | Opt-in run against a real network. Reads `CHAINCANNON_RPC_URLS`, `CHAINCANNON_PRIVATE_KEYS`, `CHAINCANNON_CHAIN_ID`, and optional `CHAINCANNON_TX_COUNT` (default 20) from exported environment variables on Node 20.3.0+. On Node 20.6+, the launcher also reads optional `packages/core/.env` with `--env-file`; earlier supported versions ignore the file with a notice. Sends zero-value self-transfers, which still spend gas. Chain 1 also requires `CHAINCANNON_ALLOW_MAINNET=1`. Prints only endpoint labels and aggregates. |
