# @chaincannon/bench

The load-testing tool we use to test `@chaincannon/core` on real chains. It runs multi-phase send ramps, records latency histograms, and writes reports.

This package is private and not published to npm. See the [root README](../../README.md) for an overview of the project, and [`docs/`](../../docs) for the `@chaincannon/core` documentation. Build the workspace first with `pnpm install --frozen-lockfile && pnpm build` from the repository root.

## Dimension test

Runs the same mint workload on a real chain and proves the result from chain state: deploys (or reuses) `SoakMintCounter`, a small contract that records each minted ID, funds 10 derived wallets, sends unique-ID `mint()` calls through ramp, hold and cool-down phases, injects provider chaos, then verifies, reports and sweeps.

```bash
pnpm -C packages/bench dimension --chain base-sepolia
pnpm -C packages/bench dimension --chain base --mainnet --max-spend 0.01 # real money
pnpm -C packages/bench dimension --chain base-sepolia --counter 0x... # reuse a deployed counter
pnpm -C packages/bench dimension --chain base-sepolia --sweep         # only return leftover funds
```

Chains: `base-sepolia`, `arbitrum-sepolia`, `ethereum-sepolia`, `base`, `arbitrum-one`, `polygon` (plus `anvil-local` for rehearsals). Defaults: testnets 10k mints ramping to 50 TPS, `ethereum-sepolia` 2k at 10 TPS, mainnets 5k at 25 TPS.

Environment (loaded from `.env`; never printed, reports use endpoint IDs only):

- `BENCHMARK_MNEMONIC`: derives the treasury (`m/44'/60'/1'/0/0`) and wallets (`m/44'/60'/0'/0/i`). Fund the treasury, not the wallets.
- `RPC_<CHAIN>`: comma-separated endpoints, e.g. `RPC_BASE_SEPOLIA=url1,url2,url3`. Keys: `RPC_BASE_SEPOLIA`, `RPC_ARBITRUM_SEPOLIA`, `RPC_ETHEREUM_SEPOLIA`, `RPC_BASE`, `RPC_ARBITRUM`, `RPC_POLYGON`.
- `DIMENSION_COUNTER_<CHAIN>`: optional counter address (same suffix as the RPC key), equivalent to `--counter`.

Flags: `--chain` (required), `--mainnet` and `--max-spend <ether>` (both required on mainnets. The run stops new sends once measured and estimated fees reach the cap, then still verifies and reports, with exit code 2. Transactions already in flight and the final sweep can push the total cost past the cap.), `--counter`, `--sweep`, `--no-sweep`, `--no-chaos`, `--no-low-wallet`, `--mints`, `--tps`, `--wallets`, `--chaos-seconds` (default 60), `--max-in-flight` (default 500), `--min-success <percent>` (success-rate threshold, default 99). Forge must be on `PATH` to compile the counter when deploying.

Safety: every endpoint must report the expected chainId, the treasury balance must cover the estimate (deploy, funding, mints, sweep, plus the float parked in wallets) or the run refuses to start, and the final sweep returns wallet balances to the treasury minus the transfer's own gas. Chaos needs at least two endpoints: the first is placed behind a loopback proxy that returns 503 at 40% of the run and hangs requests at 70%, each for `--chaos-seconds`. One wallet is deliberately funded for about 20 mints to exercise `autoFund`.

Pass criteria (each printed PASS, FAIL or SKIP, read from chain logs and nonces): every confirmed ID minted exactly once; no ID minted twice; no not-submitted ID landed; nothing landed that the library did not report; `totalSupply` delta equals confirmed count; each wallet's latest nonce equals start plus landed txs; latest equals pending nonce; zero unknown operations; `autoFund` topped up the underfunded wallet. Results go to `benchmarks/results/<chain>/dimension-<run>/` as `dimension-report.json` and `dimension-report.md`.

Real-network results (Base, Arbitrum One, Polygon and testnets): [docs/testing/real-network-dimension-2026-10.md](../../docs/testing/real-network-dimension-2026-10.md).
