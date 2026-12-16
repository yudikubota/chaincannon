# Real-network dimension test, October 2026

Date: 2026-10-17. Runner: `pnpm -C packages/bench dimension` (see [Dimension test](../../packages/bench/README.md#dimension-test)). Design context: [reliability.md](../design/reliability.md) (amendment A9), [provider-health.md](../design/provider-health.md).

## Summary

- On-chain integrity held in all four mainnet runs: every confirmed ID minted exactly once, no duplicates, no not-submitted ID landed, nothing landed unreported, nonces consistent. Only the success-rate check failed, and only on Base (full) and Arbitrum One.
- Two of four mainnet runs met the 99% threshold (Base 300-mint smoke, Polygon). Base at 4500 mints and Arbitrum One missed it for provider and wallet-pinning reasons, not for lost or duplicated transactions. No failed operation was ever signed or broadcast.
- Measured cost per mint: Base about $0.0007, Arbitrum One about $0.0025, Polygon about $0.0015.
- The testnet stage found and fixed 10+ library and runner bugs (table below). Free-tier testnet infrastructure is less reliable than mainnet; mainnet results are the acceptance gate.
- Provider health (weighted routing, scoped cooldowns, load-aware pinning) and least-busy wallet selection were added for v0.1.0 because of the two misses. With them and 30 wallets, all three mainnet reruns confirmed 100% with zero preparation failures (section 7).

| Chain | Mints | Rate | Confirmed | p50 / p95 confirmation | Mint cost | Safety checks | Result |
|---|---|---|---|---|---|---|---|
| Base (smoke, 10 TPS) | 300 | 10 TPS | 300 (100%) | 4.4 s / 6.2 s | 0.0000918 ETH (about $0.22) | 9/9 PASS | PASS |
| Base (full, 25 TPS) | 4500 | 25 TPS | 4126 (91.7%) | 7.4 s / 73.8 s | 0.00126 ETH (about $3.04) | 9/9 PASS | FAIL (success rate) |
| Arbitrum One | 1200 | 25 TPS | 1041 (86.8%) | 8.2 s / 32.0 s | 0.00107 ETH (about $2.57) | 9/9 PASS | FAIL (success rate) |
| Polygon | 2500 | 25 TPS | 2500 (100%) | 5.1 s / 7.5 s | 39.7 POL (about $3.65) | 9/9 PASS | PASS |

"Safety checks" are the nine integrity checks that are not the success rate. Prices: ETH about $2,409, POL about $0.092 on 2026-10-17.

## 1. Method

- Workload: `SoakMintCounter.mint(uint256 id)`, unique IDs, ramp, hold and cool-down phases. Mainnet default 5k mints at 25 TPS; actual sizes are per run (table above).
- Wallets: 10 derived wallets per chain, one deliberately funded for about 20 mints to force `autoFund`. Treasury funds the wallets and receives the sweep.
- Providers: 2 to 5 free-tier endpoints per chain, drawn from tenderly, drpc, alchemy, infura, ankr and tatum. A thirdweb key returned 401 and infura returned "Internal error" on some chains; both were dropped from those chains.
- Chaos: a loopback proxy in front of the first endpoint returns 503 at 40% of the run and hangs requests at 70%, each for 60 s by default.
- Verification comes from the chain, not from the library's own report: `Minted` logs, `totalSupply` delta, and `latest` versus `pending` nonces per wallet.
- Spend: mainnet cap of $5 per chain (our spending cap), enforced through `--max-spend`.
- Success threshold: 99% of planned operations confirmed (`--min-success`).

Checks: confirmed IDs minted once; no ID minted twice; no not-submitted ID landed; nothing landed that the library did not report; `totalSupply` delta equals confirmed; wallet nonce equals start plus landed; latest equals pending nonce; zero unknown operations; `autoFund` exercised; success rate.

## 2. Mainnet results

### Base, 300 mints at 10 TPS (PASS)

- 300/300 confirmed, p50 4427 ms, p95 6215 ms, max 8615 ms.
- Chaos: 1 request returned 503, 0 hung; 10 failover events.
- Cost 305,973,167,723 wei per mint (execution plus L1 fee), about $0.0007.
- This ran on the same code where Base Sepolia had earlier fallen short (see section 3).

### Base, 4500 mints at 25 TPS (FAIL: 4126 confirmed, 91.7%)

| Phase | Seconds | Target TPS | Submit TPS | Confirm TPS | Confirmed | Failed |
|---|---|---|---|---|---|---|
| ramp | 49.0 | 25 | 14.0 | 10.9 | 532 | 0 |
| hold | 126.0 | 25 | 25.0 | 22.7 | 2863 | 0 |
| cool-down | 43.7 | 3 | 6.6 | 16.5 | 723 | 374 |

- Latency: p50 7447 ms, p95 73791 ms, p99 81471 ms, max 87499 ms. Longest confirmation stall 32.9 s at 238 s.
- Failures: 374, all `SubmissionFailedError` at stage preparation, category deadline (30 s preparation deadline). None was signed or broadcast, so none cost gas and none landed. A further 30 sends are reported as `SubmissionUnknownError` (broadcast-budget); 0 operations were unresolved at close.
- Endpoints: one endpoint carried 4111 of 4137 sends (the other three: 12, 11, 3). Three of five free endpoints hit quota mid-run ("call rate limit exhausted, retry in 10m0s", "free plan rate limit", junk responses). 22 failover events.
- Chaos: 6 returned 503, 130 hung, 0 upstream failures.
- Cost: 4126 mints, 305,687,609,209 wei per mint, 0.001261 ETH total. Sweep returned 0.000505 ETH to the treasury.

### Arbitrum One, 1200 mints at 25 TPS (FAIL: 1041 confirmed, 86.8%)

- Latency: p50 8239 ms, p95 32031 ms, p99 34655 ms, max 35657 ms.
- Failures: 159, all preparation-deadline, never signed or broadcast. Hold-phase submit TPS 20.3 against a 25 TPS target.
- Root cause: 5 of the 10 wallets were pinned to an endpoint with about 800 ms send round trip. The wallet gate is held from nonce reservation to broadcast acceptance, so each such wallet sustained about 0.96 tx/s against a demand of 2.5 tx/s (25 TPS over 10 wallets). Their queues grew until the 30 s deadline. The other 5 wallets (about 290 ms RTT, about 2.4 tx/s) had zero failures and sat partly idle. Default wallet selection was plain round-robin, so it kept feeding the slow wallets.
- Endpoints: arbitrum-one-2=590, arbitrum-one-3=459, arbitrum-one-1=3 submissions. 3 failover events.
- Cost: 1,024,573,574,981 wei per mint (no L1 fee field on this chain), 0.001067 ETH total.

### Polygon, 2500 mints at 25 TPS (PASS)

- 2500/2500 confirmed, p50 5059 ms, p95 7535 ms, p99 9679 ms, max 10525 ms. Hold phase 25.0 submit TPS, 24.9 confirm TPS.
- Endpoints: polygon-2=2492, polygon-1=18, polygon-3=1. 6 failover events. Chaos: 5 returned 503.
- Cost: 0.0159 POL per mint (15,873,530,387,670,807 wei), 39.68 POL total for mints.

Cost arithmetic for scale: 1,000,000 Base mints at the measured 3.06e11 wei each is about 0.31 ETH, about $740 at $2,409. Gas price moves; treat it as an order of magnitude, not a quote.

## 3. Testnet results

Each row is one chain; "before" is a run on code before the relevant fixes, "after" is the latest run, which is the final code of the testnet stage. Sizes: 300 mints on Base Sepolia and Arbitrum Sepolia, 100 on Ethereum Sepolia.

| Chain | Run | Confirmed | p50 / p95 | Failure categories |
|---|---|---|---|---|
| Base Sepolia | before (15:54) | 273/300 (91.0%) | 14.6 s / 27.9 s | estimation 24, deadline 3 |
| Base Sepolia | mid (16:30) | 287/300 (95.7%) | 12.9 s / 24.5 s | estimation 7, rpc 6 |
| Base Sepolia | mid (16:58) | 296/300 (98.7%) | 11.9 s / 25.7 s | deadline 4 |
| Base Sepolia | after (17:22) | 300/300 (100%) | 10.1 s / 18.4 s | none |
| Arbitrum Sepolia | before (15:54) | 166/300 (55.3%) | 19.6 s / 34.0 s | deadline 134 |
| Arbitrum Sepolia | mid (16:30) | 189/300 (63.0%) | 8.8 s / 35.1 s | deadline 111 |
| Arbitrum Sepolia | after (17:22) | 300/300 (100%) | 10.8 s / 15.1 s | none |
| Ethereum Sepolia | before (15:54) | 74/100 | 37.2 s / 110.5 s | 23 unresolved, 3 never created |
| Ethereum Sepolia | mid (16:58) | 91/100 | 36.7 s / 62.8 s | deadline 5, 1 unresolved |
| Ethereum Sepolia | after (17:40) | 56/100 (56.0%) | 23.8 s / 62.3 s | deadline 44 |

Notes:

- The first Arbitrum Sepolia run (14:57) printed PASS with 0 confirmed. That was a runner bug (fixed), caused by every transaction failing validation (zero priority fee). The earliest Base Sepolia run (14:37) confirmed 299/300 with p50 45.4 s, before confirmation detection was fixed.
- Ethereum Sepolia did not improve with the code fixes. Its misses track free-tier provider behaviour: tenderly returned 429 for 102 requests including 54 broadcasts, and tatum delivered 1 submission in the whole run. The run-to-run swing (74, then 91, then 56 confirmed) is provider variance, not a regression we could isolate to code.
- Base Sepolia fell short of 99% on code that later passed on Base mainnet at 300/300 (p50 4.4 s). Testnet free-tier infrastructure is markedly less reliable than mainnet.
- Testnet latencies include the chaos windows and slow free-tier reads. Confirmation detection after the fixes is about 4 s after the block timestamp when chaos is not active.

Conclusion: testnets stay in the process as the stress environment; mainnet results are the acceptance gate.

## 4. Bugs found and fixed

In the order they surfaced.

| Symptom | Root cause | Fix |
|---|---|---|
| `autoFund` never fired | `estimateGas` sent fee fields, so the estimate was capped by balance and failed | Estimation is fee-less (see reliability.md) |
| Confirmation detected about 40 s after inclusion | Serial block scanning on slow free-tier reads; over-cap reads silently dropped; HTTP 429 with a JSON-RPC body not treated as a rate limit | Heights read and finalized 4 at a time; over-cap reads queue FIFO; 429 with a JSON-RPC body is a rate limit with a short cooldown. Now about 4 s after block timestamp without chaos |
| One hung endpoint stalled reads | A single hung endpoint consumed the read's whole 15 s deadline | The read deadline is shared across distinct eligible endpoints (2 s floor); an expired share gives the endpoint a 1 s "slow" cooldown instead of a failure |
| All Arbitrum transactions failed validation | Zero priority fee rejected as a signed-field mismatch (viem parses 0 as undefined) | Signed-field check treats a missing fee field as 0; Arbitrum Sepolia went from 0 to 300/300 confirmed |
| Reads failed instead of failing over | Transient provider errors (code 1 "no available upstream", -32005, 429, dRPC code 19 "Temporary internal error") not classified as transient | Classified as transient; preparation retries them (A9) |
| Arbitrum quote churn: 720 of 919 reservations released, 111 of 300 deadline failures | Quotes staled on every 250 ms head | EIP-1559 quote stales only when base fee rises more than 12.5% (A9) |
| Per-wallet cycle slower than arrival rate | Requotes re-ran gas estimation (about 0.7 s) | Requotes refresh fees only and keep the estimate (A9) |
| Endpoint jumped straight to 300 s cooldown | Burst of concurrent in-flight failures each escalated the cooldown | Failures of requests already in flight when a cooldown began count once (A9) |
| Broadcast retry stalled | Retry excluded the only endpoint about to recover | Exclusion is a preference while another endpoint is eligible (A9) |
| Replacement with an unaffordable bumped fee never triggered funding | Funding was requested only before the first acceptance | An `insufficient-funds` rejection of a replacement now requests a top-up for value + gas × bumped max fee, then rebroadcasts (A9) |
| Runner printed PASS with 0 confirmed; ops never created; preflight double-counted float | Runner bugs | Fixed; reports now show "never created" and a success-rate check |

The design rationale is in [reliability.md](../design/reliability.md) (A9).

## 5. Provider observations

- Free tiers exhaust quotas at sustained volume, even on mainnet. On Base, three of five endpoints hit quota mid-run and one endpoint carried 99.4% of sends (4111 of 4137).
- Send round trip differs by more than 2x between endpoints (about 800 ms versus about 290 ms on Arbitrum One) and decides per-wallet throughput.
- Error shapes vary and are not standard: "call rate limit exhausted, retry in 10m0s", "free plan rate limit", junk responses, dRPC code 19, code 1 "no available upstream", HTTP 429 with a JSON-RPC body.
- Key and plan problems appear as ordinary errors: a thirdweb key returned 401; infura returned "Internal error" on some chains.
- Ethereum Sepolia free tiers were the weakest observed (tenderly 429s, tatum 1 submission).
- With the chaos proxy active (503 window, then blackhole window) no run lost, duplicated or double-minted a transaction; the chaos cost was latency, not correctness.

## 6. Guidance for production

- Size the wallet count to the target rate. Per-wallet throughput is about 1 / (sign + send round trip). At 800 ms RTT, 25 TPS needs at least about 25 to 40 wallets; at 290 ms, 10 wallets carry about 24 TPS.
- Use paid endpoints or several providers per chain. Free tiers exhaust quotas at volume.
- Keep the outcome contract: on `SubmissionUnknownError`, persist the reference and reconcile; do not mint again. `SubmissionFailedError` with outcome `not-submitted` is safe to retry.
- For deployments that run one wallet per pod, each pod's rate is capped by that wallet's round trip, about 1 / RTT. Scale by adding pods, and give each pod at least two independent endpoints.
- With provider health, 30 wallets sustained 25 TPS at 100% on all three mainnets using free endpoints (section 7). The runs were short (450 to 1000 mints); quota exhaustion over hours is untested, so paid endpoints remain the recommendation for production volume.

## 7. Next steps

Decision: provider health (weighted routing, scoped cooldowns, load-aware pinning) and least-busy wallet selection were implemented for v0.1.0, because Base and Arbitrum One missed 99% for provider reasons (design: docs/design/provider-health.md). Reruns used the remaining budget.

### Reruns after provider health

| Chain | Mints / TPS | Confirmed | p50 / p95 | Cost | Result |
|---|---|---|---|---|---|
| Base | 1000 / 25 | 1000 (100%) | 6.7 s / 13.3 s | 0.000306 ETH (about $0.74) | PASS, 10/10 checks |
| Arbitrum One | 500 / 25 | 500 (100%) | 7.0 s / 11.9 s | 0.000511 ETH (about $1.23) | PASS, 10/10 checks |
| Polygon | 450 / 25 | 450 (100%) | 5.4 s / 7.8 s | 7.14 POL (about $0.66) | PASS, 10/10 checks |

All three used 30 wallets (about 0.8 tx/s each at 25 TPS), the same counters and providers as the first runs, and the chaos proxy (20 s windows). Sizes were set by the remaining budget, not by a limit of the library.

- Zero preparation-deadline failures on every chain, against 374 (Base) and 159 (Arbitrum One) before. Base had 2 sends reported unknown during broadcast; both resolved to confirmed.
- Arbitrum One p95 fell from 32.0 s to 11.9 s; Base p95 from 73.8 s to 13.3 s (smaller run, so not a like-for-like comparison).
- Send distribution: Polygon now splits across two endpoints (239 / 223) instead of one (2492 of 2511). Base and Arbitrum One still lean on one endpoint (937 of 1031, 451 of 531) because the other free endpoints are rate-limited for sends; routing moves wallets off them, it cannot create capacity.
- Per-chain spend including the first runs stayed under the $5 cap.

Testnet runs on the same code (free tiers, 1000 mints at 25 TPS, 10 wallets): Base Sepolia 981/1000 (a pass at the 95% threshold we set for testnets with chaos on; the default is 99%), Arbitrum Sepolia 918/1000 with one operation unresolved at close. A 30-wallet Base Sepolia run confirmed 497/500. The remaining testnet misses are preparation deadlines from wallet queuing on slow free endpoints, consistent with the wallet-sizing guidance in section 6.

The reruns also surfaced two runner bugs, now fixed: setup and sweep read 30 wallet balances in one burst and crashed on a free-tier 429 before any mint (now bounded to 4 at a time with backoff and failover), and the sweep spent minutes estimating transfers from never-funded wallets.

Also pending:

- Ethereum Sepolia retest with a different provider mix.
- Optional WebSocket `newHeads` streaming as a plugin. It would save about 0.5 s on average detection and costs reconnect and backfill complexity; the polling fallback stays.
