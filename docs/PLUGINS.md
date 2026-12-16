# Plugins

A plugin is a function that registers gas policies, control hooks, or observers. Register plugins with `cannon.use(plugin, options)` before `init()` (or the first send). After that, registration throws `ConfigurationFrozenError`.

```ts
import { autoFund, maxGas } from "@chaincannon/core/plugins"; // also exported from "@chaincannon/core"

cannon.use(maxGas, { maxFeePerGasWei: 5_000_000_000n });
await cannon.init();
```

| Plugin | Purpose |
|---|---|
| [`maxGas`](#maxgas) | Rejects any attempt (initial or fee bump) above a gas limit, fee cap, or execution-fee cap |
| [`autoFund`](#autofund) | Tops up a wallet from the treasury when an RPC rejects a send for insufficient funds, then retries it |

## `maxGas`

Example: [`04-custom-gas-policy.ts`](examples/src/04-custom-gas-policy.ts)

| Option | Type | Rejects when |
|---|---|---|
| `maxGas` | `bigint` | Gas limit exceeds it |
| `maxFeePerGasWei` | `bigint` | `maxFeePerGas` (or `gasPrice` for legacy) exceeds it |
| `maxExecutionFeeWei` | `bigint` | `gasLimit x maxFeePerGas` exceeds it |

All options are optional, but `options` itself is required. Values must be non-negative `bigint`s.

Behavior:

- The policy sees the exact transaction about to be signed, including bumped fees.
- **Initial attempt rejected:** `send` fails with `SubmissionFailedError`, category `"policy"`. Nothing was sent.
- **Fee bump rejected:** the bump is not sent. The operation keeps its existing attempts, keeps rebroadcasting them, and may be quarantined at `trackingTimeoutMs`. The nonce is never released by a policy decision.
- **`maxExecutionFeeWei` is not total cost.** It excludes `value` and, on Base and other OP-stack chains, the L1 data fee charged on top of execution gas.
- `replacement.maxFeePerGasWei` in the config is a separate cap that applies only to fee bumps. Use `maxGas` when the cap must also cover the first attempt.

## `autoFund`

Example: [`03-auto-fund-plugin.ts`](examples/src/03-auto-fund-plugin.ts)

Requires `treasury` in the config. The treasury must not also be listed in `wallets`.

| Option | Type | Description |
|---|---|---|
| `refundAmountWei` | `bigint` | Top-up amount. Must be positive. |
| `minTopUpWei` | `bigint` | Lower bound on each top-up amount, not a target wallet balance. Must be non-negative. |
| `destinations` | `Address[]` | Optional allow-list of wallets that may be funded. Others are not topped up. |

How it works:

1. An RPC definitively rejects an attempt with "insufficient funds". Nothing was sent, so this is safe to act on.
2. The wallet pauses synchronously for new operations (pause reason `funding`) before releasing its gate, so a queued higher nonce cannot pass the failed send.
3. `autoFund` sends `max(refundAmountWei, minTopUpWei, required)` from the treasury, where `required` is `value + gasLimit x maxFeePerGas` of the failed transaction. Concurrent requests for the same wallet share one top-up.
4. The top-up goes through the same nonce ledger, broadcast, and confirmation path as any send, using a reserved maintenance slot (`maintenanceSlots`, default 1) so it cannot be starved by a full `maxInFlight`.
5. Once the top-up is final, the original signed bytes are retried once while the funding pause still blocks later initial sends. The pause clears after the retry disposition or successful release of the definitely-unbroadcast nonce. Failed nonce cleanup retains ownership and the pause.

Outcomes:

| Top-up result | Effect on the original send | Wallet |
|---|---|---|
| Confirmed | Retried once | Resumes after retry disposition |
| Reverted, failed, or rejected | `SubmissionFailedError`, category `"rpc-rejected"` | Resumes after successful nonce cleanup |
| Unknown (possibly sent) | `SubmissionFailedError` | Stays paused until the top-up settles, for at most `trackingTimeoutMs`. The treasury nonce is never reused. |

An `unknown` funding result (from `autoFund` or a custom `onFundingRequired` hook) is tracked by receipt lookup of its `ref` through the RPC executor, the same read-only lookup `waitForConfirmation` uses for refs this instance does not hold. A transfer sent by an external treasury therefore lifts the pause when it is mined. If no receipt appears within `trackingTimeoutMs`, the pause lifts anyway and a `diagnostic` with `reason: "funding-unknown-expired"` is emitted. If the lookup itself fails (for example when `waitForConfirmation` lookups already use every `maxTrackedOperations` lookup slot), the pause lifts with `reason: "funding-watch-failed"`; its cause holds only the error name and code.

On Base and other OP-stack chains, `required` does not include the L1 data fee. Set `refundAmountWei` with margin.

## Writing a gas policy

A `GasPolicy` approves, rejects, or defers each proposed transaction before it is signed. Pass one as `gasPolicy` in the config, or register it from a plugin with `context.registerGasPolicy(policy)`. Source: [`interfaces/gas-policy.ts`](../packages/core/src/interfaces/gas-policy.ts).

```ts
interface GasPolicy {
  evaluate(input: GasEvaluation): GasPolicyDecision | Promise<GasPolicyDecision>;
  onConfirmed?(input: { operationId: string; gasUsed: bigint; effectiveGasPrice: bigint }): void | Promise<void>;
}

interface GasEvaluation {
  operationId: string;
  phase: "initial" | "replacement";
  proposed: PreparedIntent | PreparedTransaction; // chainId, address, to, value, data, gas, fees (+ nonce)
  quote: FeeQuote; // market fees, blockNumber, baseFeePerGas
  executionFeeBoundWei: bigint; // gas x fee cap
  control: OperationControl;
}

type GasPolicyDecision =
  | { action: "approve"; fees?: ResolvedFees; gas?: bigint }
  | { action: "reject"; reason: string }
  | { action: "defer"; waitMs: number; reason: string };
```

| Decision | Initial attempt | Fee bump |
|---|---|---|
| `approve` | Continues. Optional `fees` / `gas` override the proposal. | Continues. Optional `fees` override; `gas` must not change. |
| `reject` | `SubmissionFailedError`, category `"policy"` | Bump skipped; existing attempts keep being tracked |
| `defer` | Waits `waitMs`, then re-quotes and asks again, within `preparationTimeoutMs` | Waits, then re-quotes, within the current repair pass; the next pass tries again |

Rules:

- Policies run in order: the config `gasPolicy` first, then plugin policies in registration order. Each sees the previous policy's overrides. All must approve.
- An override must keep the fee type (`legacy` vs `eip1559`). Overrides are re-validated, so a policy cannot bypass another policy's cap: when any policy overrides, every policy is asked again about the final values.
- Nothing is reserved or signed while a policy runs or defers, so no wallet gate is held during a policy wait. A quote refresh retains queue priority over later initial sends for up to one `feeQuoteTtlMs`, while allowing earlier exposed repairs; a longer defer gives up that priority and rejoins the queue.
- `onConfirmed` receives actual gas used and price for budgeting.

Example that waits for cheaper blocks instead of failing:

```ts
import type { GasPolicy } from "@chaincannon/core";

const waitForCheapBlocks: GasPolicy = {
  evaluate({ phase, quote }) {
    if (phase === "replacement") return { action: "approve" };
    if (quote.baseFeePerGas !== undefined && quote.baseFeePerGas > 2_000_000_000n) {
      return { action: "defer", waitMs: 2_000, reason: "base fee above 2 gwei" };
    }
    return { action: "approve" };
  },
};
```

## Writing a plugin

```ts
type ChainCannonPlugin<T> = (context: PluginContext, options?: T) => undefined | PluginCleanup;
```

A plugin registers synchronously and may return a cleanup function. Cleanups run during `close()` in reverse registration order and receive `{ mode, control }`. Long-running work belongs in awaited control hooks, not in registration.

| `PluginContext` method | Use |
|---|---|
| `observe(event, observer)` | Subscribe to [events](GUIDE.md#events). Returns an unsubscribe function. |
| `registerGasPolicy(policy)` | Add a [gas policy](#writing-a-gas-policy). |
| `registerControlHooks(hooks)` | Add [`beforeSign`, `beforeBroadcast`, or `onFundingRequired`](API.md#control-hooks). |
| `submitMaintenance({ operationId, request, control })` | Send from the treasury wallet using the maintenance slot. |
| `waitForConfirmation(ref, options)` | Same as the public method. |

Example: [`06-custom-plugin.ts`](examples/src/06-custom-plugin.ts) counts final outcomes and prints them at close. Observers run after ChainCannon's bookkeeping; a throwing observer is reported to `diagnostic` and never affects a transaction.
