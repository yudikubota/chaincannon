# Provider health design

This is a design record for maintainers. It describes the RPC routing and recovery behavior shipped in v0.1.0. For usage, see the [Guide](../GUIDE.md).

Status: implemented (slices 0-3, plus least-busy wallet selection in §10). Slices 4-7 not started. Deviations from the text below are listed in §11. Extends docs/design/reliability.md §3 (executor selection, cooldowns), §5 (tracker reads), §7 (client timeout). Does not touch outcome rules.

## 0. State before this design

- DefaultRpcExecutor (294 lines, at the limit) owns selection (select, pick), chain verification and pins.
- rpc-executor-health.ts holds the whole health model: failures, retryAtMs, quarantined, unsupportedMethods per endpoint.
- pick() is a round-robin #cursor. A wallet's first send pins it to whatever the cursor returned. Pins drop only when that endpoint fails.
- markEndpointFailure is endpoint-wide: a 429 on eth_sendRawTransaction also parks reads on that endpoint.
- A 503 becomes RpcRateLimitError with clearsQuickly=false, so it takes the full exponential cooldown (30 s to 300 s). A first-ever failure costs the full cooldownMs.
- RpcRequestScope.share() gives each read attempt an equal slice of the deadline with a 2 s floor. A hung endpoint costs a whole slice before failover.
- No latency, rate or head-lag signals exist. getBlockReceipts and getTransactionReceipt are treated as equal-cost.
- RpcHealthSnapshot and RpcExecutor.health() are not exported from src/index.ts; only reachable via the advanced components.rpc factory. broadcast-probe.ts reads health(). Additive optional fields are safe.

## 1. Goals, non-goals, placement

Goals: spread load by measured health instead of pinning; detect a bad provider in a few requests, not 30 s; separate endpoint-level faults (down, hung) from capability-level limits (send rate limit, heavy method, lagging head); recover gradually without flapping; make behaviour measurable.

Non-goals:
- No change to SubmissionFailedError / SubmissionUnknownError rules or BroadcastEvidence mapping. Health only picks which endpoint, never what a response means.
- No speculative broadcasts (a hedged eth_sendRawTransaction breaks one-invocation-per-evidence accounting).
- No new pluggable interface; selection strategy is not an extension point (supply components.rpc instead).
- No percentile sketches in the routing path, no randomness.

Placement: extend DefaultRpcExecutor, do not replace. A new internal HealthBook is the single owner of per-endpoint state; the executor reports outcomes to it and asks it for ranked candidates. RpcEndpointState.failures and retryAtMs become derived so health() and broadcast-probe keep working.

Public surface (all additive): optional health?: Partial<RpcHealthOptions> on RpcExecutorOptions; optional fields on RpcHealthSnapshot; optional capacity?() on RpcExecutor. No new required config. rpcCooldownMs / maxRpcCooldownMs stay as upper bounds of breaker open time. A user-facing rpcHealth config on ChainCannonConfig is deferred.

## 2. Health model

Cells: state per endpoint x capability class, plus a small endpoint-level record for transport faults.

| Class | Methods | Cost | Priority |
|---|---|---|---|
| light | eth_chainId, getTransactionCount, getBalance, gasPrice, maxPriorityFeePerGas, estimateGas | 1 | send-path |
| tx | getTransactionReceipt, getTransactionByHash | 1 | tracking |
| block | getBlockByNumber | 1 | tracking |
| heavy | getBlockReceipts (future getLogs) | 5 | tracking |
| send | eth_sendRawTransaction | 1 | critical |

Method-to-class map is a pure rpc-method-class.ts; no new input field. Scopes: transport faults (timeout, connection error, 5xx, malformed body) are endpoint-wide; rate limits, unsupported methods and range limits are cell-scoped.

Signals per cell (time-based, lazy from Clock.now(), no timers):
- Latency: RFC 6298 estimator, srtt (alpha 1/8) and rttvar (beta 1/4). Routing p95 estimate = srtt + 2*rttvar. A request cancelled or hedged away after t ms feeds t as a censored sample; otherwise a hung endpoint never gets worse.
- Outcome rates: decayed counters good and bad, 30 s half-life (value *= 0.5^(dt/30000) on access).
- Failure weights into bad: timeout/transport/5xx/malformed 1.0 (also counts to endpoint breaker); 429 or rate-limit code 0.5 (cell-scoped); transient RPC error (-32603, -32005, "backend error") 0.3; unknown block (19/26, "header not found") 0, recorded as head-lag miss; valid semantic error (revert, nonce, underpriced) 0 and counts as a good latency sample.
- Rate-limit state: limitedUntil = max(Retry-After, 250 ms) * 2^k, k = consecutive hits in cell; cap 30 s reads, 60 s sends; k resets after 10 s without a hit.
- Capability flags: unsupported (-32601) becomes an expiring flag, 10 min TTL (was forever). maxBlockSpan learned from "block range" errors (parse number from message, else halve); inert in v0.1 since nothing calls getLogs.
- Head lag: every getBlockByNumber result and receipt blockNumber updates head[endpoint]. bestHead = max over last 10 s. Lag counts only if observation is under 5 s old. Unknown-block on height h sets headMissAt=h.

Score for a cell, n = good + bad + prior(2):
- availability = (good + 2) / n
- latencyFactor = clamp(peerMedianP95 / ownP95, 0.1, 1), relative to peers' median for the same cell; 1 with fewer than 3 samples or a single peer
- lagFactor = 0.5^max(0, lagBlocks - 1), only for block-pinned reads (block, heavy, tx for a recent hash); one block of lag is free
- score = availability * latencyFactor * lagFactor
- weight = max(0.02, score^2) * rampFactor * saturationFactor (rampFactor 1 outside recovery; saturationFactor 0.1 at concurrency window)
- Cold start: availability = 1, latencyFactor = 1, so initial spread is even.

Determinism: decay is a pure function of timestamps; no RNG, no wall clock; tests/support/fake-clock.ts drives everything.

## 3. Routing

Selection: select() keeps its filters (quarantine, unsupported, excludeEndpointIds, failed, targeted probe) and replaces pick() with smooth weighted round-robin (nginx algorithm) over candidates' weight for the call's cell. Deterministic, proportional within one pick.
- Cells that are open, limitedUntil in the future, or unsupported are removed.
- Half-open cells enter only through the probe rule in §4.
- If every cell is out, light/tx/block reads wait as today (waitForPool). A heavy read fails fast with unavailableRpc instead of waiting; the tracker already falls back to per-hash receipts and waiting would burn the read share on an optional optimisation.

Adaptive concurrency (AIMD):
- One window per endpoint x {read, send}. Initial 8 reads / 4 sends, min 1, max 64 / 128.
- +1/cwnd per success; x0.5 on rate limit or timeout, at most once per second. Heavy calls consume 5 units.
- Soft limit: a full cell gets saturationFactor 0.1, never a hard exclusion (no deadlock). A Retry-After pause is the only hard stop.
- Within an endpoint, tracking reads use at most 70% of the read window, keeping 30% for send-path preparation reads.

Capability-aware:
- A send 429 opens only the send cell; reads continue. Replaces today's endpoint-wide cooldown and fixes "tenderly 429s the second send but reads fine".
- Cooling send for 250 ms to 60 s makes the engine's existing exclude-and-retry route sends elsewhere.
- Range-limited / heavy-hostile endpoints (alchemy getBlockReceipts, 10-block getLogs) are handled by the cell and maxBlockSpan; a read needing more than the learned span skips that endpoint.

Head-lag routing:
- A height-pinned read prefers endpoints known to have reached that height (internal ring of last 64 heights with the endpoint IDs that reported each).
- Lagging endpoints get lagFactor below 1 and are not penalised as failures.
- An unknown-block miss moves to the next endpoint immediately, without waiting out a share.

Hedged reads (light, tx, block only; never heavy or send):
- When: primary in flight longer than clamp(ownP95, 300, 1200) ms; default 1000 ms until 5 samples exist.
- To whom: best other eligible endpoint by weight, not in failed/excludeEndpointIds, cell unsaturated and closed.
- Limit: one hedge per read; first success wins and aborts the loser.
- Budget: token bucket of 10% of primary reads over a 10 s window, burst 5.
- Off when: one candidate only, any cell in the pool rate-limited within 5 s, or capacity() < 0.5.
- Attribution: an aborted loser is not a failure but its elapsed time is a censored latency sample. Hung-endpoint cost drops from the 2 s floor to about 1 s; share logic stays as backstop.

Wallet pinning: soft affinity. Ordering safety comes from the per-wallet gate (A1), which holds until acceptance evidence, not from the endpoint. Residual risk of switching endpoints between sends is a node a block behind returning nonce-too-high, already a definite refusal handled by A8.
1. Initial pin: choose endpoint minimising recentSendCount / weight(send); recentSendCount is a 10 s decayed count of sends from pinned wallets. Replaces the round-robin cursor and removes the 157-of-176 concentration.
2. Keep rule: pin holds while the endpoint's send cell is closed and not limited and score >= 0.5 * bestAlternativeScore.
3. Forced re-pin: breaker opens, send cell limited, or keep rule fails.
4. Rebalance re-pin: endpoint carries more than 2x its weight-proportional share of sends for 10 s; move its least-recently-sending wallets. A wallet re-pins at most once per 10 s.
5. Re-evaluated only at a send boundary (the gate guarantees prior send settled).
6. No fan-out: one invocation per send. Unknown-outcome retry stays the engine's job (excludeEndpointIds plus probe), unchanged.

## 4. Recovery

Circuit breaker per endpoint (transport faults) and per cell (rate limits): closed, open, half-open.
- Open: two consecutive hard failures within 10 s on an endpoint, or decayed failure ratio >= 0.5 with >= 4 effective samples. A single failure only lowers score. Detection takes 2 failed requests (~2 s under blackhole thanks to hedging).
- Open duration: min(rpcCooldownMs, 2 s) * 2^n, capped at maxRpcCooldownMs. A 429 uses limitedUntil instead.
- Half-open: after the window, exactly one in-flight probe at a time using normal low-priority read traffic (light reads preferred; a probe never carries a broadcast). Three consecutive successes close it for reads. Two light-probe successes re-qualify the send cell; for a limited send cell the first real send after limitedUntil is the probe. If that send is rate-limited again, limitedUntil doubles up to 60 s (cost: one extra unknown send plus a retry, bounded by the cap). Any probe failure reopens with n+1.
- Ramp: after closing, rampFactor rises linearly 0.1 to 1 over 30 s; AIMD window restarts at 2.
- Anti-flap: n increments only when the endpoint reopens within 60 s of closing; resets after 120 s fully closed without a hard failure. During the ramp a single hard failure reopens (hysteresis). After 3 opens in 60 s the next open duration is forced to maxRpcCooldownMs.

## 5. Observability

- RpcHealthSnapshot additive optional fields (endpoint IDs and safe labels only, no URLs/keys): breaker, weightShare (0-1 across pool), rampFactor; cells[class]: { score, srtt, p95Est, goodRate, rateLimitHits, limitedUntilMs, cwnd, inFlight, requests }; headLagBlocks, openCount, lastTransitionAtMs (monotonic).
- Transition events only, never per request: breaker transitions, pin moves, hedge-budget exhaustion go to the existing diagnostic sink as "rpc-health" diagnostics with endpointId, cell, reason. Executor gets an optional onHealthEvent wired to the sink in lifecycle/setup.ts.
- Diagnostics-only in v0.1. No public getRpcHealth() until the snapshot shape survives a release. health() stays reachable for advanced users.
- Counters (requests, hedges, rateLimited) feed the dimension-runner load-spread metrics.

## 6. Interaction with tracker budget and admission

- Tracker: tracking reads capped at 70% of the shared per-endpoint read window (§3). RpcExecutor gains optional capacity?(): { factor: number } = healthy weight over recent peak, floored at 0.25. When factor < 0.5 the tracker skips per-block getBlockReceipts and relies on the authoritative periodic receipt sweep (§5). Read at the top of each sweep; the tracker's own concurrency cap is unchanged.
- Admission: optional capacity?: () => number on AdmissionControllerOptions. Effective active limit = max(1, floor(maxInFlight * factor)) evaluated at admit and queue-drain; decrease immediate, increase rate-limited to 10%/s. Tracked and queued limits are not shrunk; existing leases never revoked; maxQueuedSubmissions still gives the typed capacity rejection.

## 7. Test plan

Unit (fake clock, no RNG):
- decay exactness at 1x and 2x half-life
- breaker table tests: timed outcome sequences vs expected state and weight
- smooth WRR proportionality within one pick over 1000 picks
- AIMD sawtooth and once-per-second decrease guard
- pin rules: no re-pin within 10 s, forced re-pin on open, rebalance moves only idle wallets
- hedge: budget exhaustion, off when a cell is limited, aborted loser is not a failure
- head-lag: unknown-block miss is not a hard failure
- contract test: for each error shape, sendErrorEvidence output identical with health book on/off (proves no outcome rule changed)
- existing broadcast-engine and executor suites pass unchanged

E2E on anvil (tests/e2e/proxy-helpers.ts, shape of rpc-failover.test.ts): four proxies in front of one anvil: A healthy, B 503 window, C blackhole window, D 429 on every send after the first. Assert: no wallet stuck on a faulty endpoint, no unknown outcomes added vs baseline, reads keep succeeding, endpoint recovers after the window.

Dimension-runner on real testnets (Arbitrum Sepolia plus free-tier mix):

| Metric | Target |
|---|---|
| Max endpoint share among healthy | <= 1.5x weight-proportional fair share |
| Detection latency, 503 | weight < 10% of fair within 3 failed requests or 5 s |
| Detection latency, blackhole | 2 timeouts; hedged reads complete in about 1.2 s |
| Read success rate during chaos | >= 99.5% |
| unknown outcomes vs baseline | not higher |
| Recovery | >= 80% of fair share within 60 s of window end |
| Flaps per chaos window | <= 2 |
| Hedge overhead | <= 10% extra reads |
| 429 count vs baseline | reduced >= 50% |

## 8. Rollout and file layout

Slice 0 (pure refactor, no behaviour change): rpc-executor.ts is 294/300, so split first. Move select, pick, verifyChain into rpc-executor-selection.ts (currently only isTargetedProbe) and send into rpc-executor-send.ts. Target rpc-executor.ts about 150 lines.

| Slice | Contents | Files (each < 300) |
|---|---|---|
| 1 | Health book: cells, decay, scoring, breaker. Executor reports outcomes; health() derives old fields; snapshot gains optional fields | rpc-method-class.ts, rpc-health-cell.ts, rpc-health-breaker.ts, rpc-health-score.ts, rpc-health-book.ts, interfaces/rpc-health.ts |
| 2 | Weighted selection, cell-scoped cooldowns (send 429 no longer parks reads), 503 as endpoint-down, heavy fail-fast | rpc-selector.ts, edits in rpc-executor-health.ts and rpc-executor-read.ts |
| 3 | Load-aware pinning and rebalance | rpc-pin-balancer.ts |
| 4 | Hedged reads with budget | rpc-hedge.ts |
| 5 | AIMD windows, tracking vs send-path split | rpc-limiter.ts |
| 6 | Head-lag index, diagnostics events, capacity() | rpc-head-index.ts |
| 7 | Tracker skip rule, admission capacity option | edits in confirmation-tracker.ts, admission-controller.ts |

Recommendation: v0.1.0 = slice 0 plus slices 1-3 (fix observed pin concentration and send-429 starving reads, sane 503 handling; additive, low risk). v0.1.x / v0.2 = slices 4-7. Hedging is the highest-value item after slice 3 and should follow once the chaos e2e passes. AIMD, head-lag and admission coupling need real-testnet tuning first.

## 9. Risks and open questions

Decisions (resolved):
- First-failure window shortened to 2 s; the breaker opens on 2 consecutive hard failures.
- Hedging deferred to slice 4.
- No public getRpcHealth(); health is observable through diagnostics events only.
- A real broadcast may serve as the half-open probe of a rate-limited send cell.

Risks and mitigations:
- Endpoint switching between sends causes more nonce-too-high on lagging nodes: gate guarantees prior acceptance, A8 handles it; re-pin rate limit and lagFactor reduce exposure; watch the metric in e2e.
- Hedging amplifies an outage or burns quota: budget cap; off when any cell is rate-limited or capacity < 0.5.
- Slow-start ramp under-uses a recovered endpoint: 30 s ramp is tunable; recovery-time metric guards it.
- Single-endpoint pools: nothing to hedge or rebalance; breaker open still waits as today (existing "do not force a cooled-down endpoint healthy" rule).
- Complexity vs 300-line limit: strict module split above; slice 0 first.
- Latency factor misjudges on cold/tiny sample: neutral factor under 3 samples; relative to peer median, not absolute.

## 10. Wallet selection (least-busy)

Problem: admission picked wallets round-robin. Each wallet's gate is held from nonce reservation to RPC acceptance, so a wallet sends at about 1 / send RTT. On Arbitrum One, half the wallets were pinned to an endpoint with ~800 ms RTT (≈0.96 tx/s) while demand was ≈2.5 tx/s per wallet. Their gate queues grew until operations hit preparationTimeoutMs (30 s): 159 of 1200 failed before broadcast while wallets on fast endpoints sat idle.

Rule (src/defaults/admission-load.ts): among unpaused wallets, pick the one with the smallest projected wait.
- backlog = admitted operations whose initial send has not released the wallet gate.
- hold = EWMA (α 0.2) of completed gate holds per wallet; before any sample, the mean of known holds, else 1.
- projectedWait = backlog × max(hold, elapsed time of the current holder). The elapsed term makes a holder stuck on a hung endpoint count before it reports.
- Ties keep round-robin cursor order, so an idle pool behaves exactly as before. Explicit `wallet` requests and maintenance selection are unchanged. No public API change.

A simulation (tests/unit/admission-least-busy.test.ts: 25 tx/s for 60 s, five wallets at 800 ms hold and five at 100 ms) goes from 190 preparation-deadline failures under round-robin to 0, with waits under 2 s.

## 11. Implementation notes and deviations

Built as in §§1-5 and §8 slices 0-3. Differences from the text:
- Flap rule: only opens from closed count toward "3 opens in 60 s". Failed half-open probes during one outage just double the window; otherwise a 15 s outage parked an endpoint at maxRpcCooldownMs.
- Pin move targets rank by pinned wallets / weight first, recent send count second. Ranking by send count first herded bursts of concurrent moves onto one endpoint (wallets that just moved have not sent yet); the first anvil dimension run put 1645 of 3011 sends on one of four endpoints.
- latencyFactor adds 20 ms to both sides of the ratio, so millisecond jitter on local or co-located nodes is not read as slowness.
- Rebalance moves at most one wallet off an endpoint per 2 s (not in §3).
- The initial pin counts as a move for the 10 s re-pin limit. Only sends create pins; reads follow an eligible pin.
- Sends never act as the half-open probe. A send waiting on a half-open endpoint triggers a synthetic eth_chainId probe; sends re-qualify after 2 light probe successes. A targeted-probe success does not close an open breaker.
- The synthetic probe runs only when the endpoint is not parked, its light cell is not rate-limited and the probe slot is free. It must return the routing chain id: a different id quarantines the endpoint (same rule as the first chain check) and counts as a hard failure.
- A probe that ends without a verdict keeps the slot: 100 ms after a cancellation or rate limit (the light-cell pause then gates the next one), 1 s after a transient answer (-32603, -32005). A send waiter sleeps until the next probe is possible. Before this, a 429 or -32603 probe answer re-probed at once (about 75k eth_chainId calls per second on one endpoint).
- Background probes: every successful selection starts a light probe on each half-open endpoint whose slot is free, so a breaker closes (3 probes) without read traffic routed to it. Still one probe per endpoint at a time.
- A read whose deadline share expires keeps the existing 1 s park and counts as a censored hard failure for light, tx and block reads, so a blackholed endpoint still opens. A timed-out heavy read (getBlockReceipts on a busy block) is slowness: censored latency sample and a 10 s pause of the heavy cell only, no breaker count, no park; it emits cell-limited with reason "slow".
- Latency verdicts expire: all cells forget srtt/rttvar when the breaker closes, and a cell without samples for 60 s scores latency as cold (neutral). A stale slow verdict no longer drags score or churns pins.
- A throwing onHealthEvent listener is contained; health events fire inside report paths and must never turn accepted or unknown evidence into an exception.
- `health` overrides are validated: durations finite and positive (rampMs, repinIntervalMs may be 0), halfOpenSuccesses a positive integer, enabled boolean; otherwise ConfigurationError with field `health.<name>`.
- Contract test (§7): broadcast evidence for every response shape and attemptIndex 0/1 is a golden captured from the pre-health executor (tests/support/broadcast-evidence.golden.json), checked with health on and off, beside an open breaker, on a re-qualified half-open endpoint, and with the breaker opening or reaching half-open mid-flight.
- §10 gate observer: a holder yielding for a quote refresh is reported released before the queue pump can grant the same wallet, so the new holder's hold timer survives.
- weightShare in the snapshot is computed on the light class.
- Codes 19 / 26 and "header not found" are neutral for health (no failure, no success).
- Health events reuse DiagnosticEvent unchanged: component "rpc-health", cause { name: "RpcHealthEvent", message: "<endpointId>[ cell]: reason", code: transition }.
- `health.enabled: false` keeps breakers and rate-limit cells but uses equal weights and sticky pins.
- Not implemented: the unsupported-method TTL (JsonRpcClient caches -32601 for the instance's life), and all of slices 4-7 (hedging, AIMD/saturation, head-lag and lagFactor, capacity()).

Validation: anvil dimension run with chaos, 3000 mints at 40 TPS, four endpoint URLs on one node (the first behind the 503/blackhole proxy): all checks PASS, submissions 125 / 901 / 901 / 1084, one wallet failover. Re-run after the review fixes above: all checks PASS, 3000/3000 confirmed, submissions 125 / 1088 / 902 / 896, one wallet failover, p95 confirmation 1.7 s. tests/e2e/provider-health.test.ts covers the §7 four-proxy scenario.
