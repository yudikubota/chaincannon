import {
	ConfigurationFrozenError,
	InvalidTransactionError,
	SubmissionUnknownError,
} from "../error-classes.js";
import type { WalletPause } from "../interfaces/admission-controller.js";
import type { GasEvaluation, GasPolicy, GasPolicyDecision } from "../interfaces/gas-policy.js";
import type { ControlHooks, FundingDecision } from "../interfaces/lifecycle-hooks.js";
import type { ChainCannonPlugin, PluginCleanup, PluginContext } from "../interfaces/plugin.js";
import type { InternalSignedAttempt, ResolvedFees, SubmissionRef } from "../lifecycle-types.js";
import { possiblyAccepted } from "./broadcast-exposure.js";
import { holdFundingPause, resumeFunding, watchFunding } from "./funding-watch.js";
import { type Operation, type Runtime, terminal, walletPause } from "./operation.js";

export class PluginRegistry {
	readonly hooks: ControlHooks[];
	readonly policies: GasPolicy[];
	readonly cleanups: PluginCleanup[] = [];
	frozen = false;
	disposing = false;
	constructor(hooks: readonly ControlHooks[], policy?: GasPolicy) {
		this.hooks = [...hooks];
		this.policies = policy ? [policy] : [];
	}
	use<T>(plugin: ChainCannonPlugin<T>, context: PluginContext, options?: T): void {
		this.check();
		const cleanup = plugin(context, options);
		if (cleanup) this.cleanups.push(cleanup);
	}
	registerHook(hook: ControlHooks): () => void {
		this.check();
		const snapshot = snapshotControlHooks(hook);
		this.hooks.push(snapshot);
		return () => this.remove(this.hooks, snapshot);
	}
	registerPolicy(policy: GasPolicy): () => void {
		this.check();
		this.policies.push(policy);
		return () => this.remove(this.policies, policy);
	}
	check(): void {
		if (this.frozen) throw new ConfigurationFrozenError({ field: "plugins" });
	}
	combinedPolicy(): GasPolicy {
		return {
			evaluate: (input) => this.evaluate(input),
			onConfirmed: async (input) => {
				for (const policy of this.policies) await policy.onConfirmed?.(input);
			},
		};
	}
	private remove<T>(array: T[], item: T): void {
		if (!this.disposing) this.check();
		const index = array.indexOf(item);
		if (index >= 0) array.splice(index, 1);
	}
	private async evaluate(input: GasEvaluation): Promise<GasPolicyDecision> {
		let proposed = input.proposed;
		let overridden = false;
		for (const policy of this.policies) {
			const feeCap =
				proposed.fees.type === "legacy" ? proposed.fees.gasPrice : proposed.fees.maxFeePerGas;
			const decision = await policy.evaluate({
				...input,
				proposed,
				executionFeeBoundWei: proposed.gas * feeCap,
			});
			if (decision.action !== "approve") return decision;
			if (decision.fees && decision.fees.type !== proposed.fees.type)
				throw new InvalidTransactionError({ field: "fees.type", reason: "mismatch" });
			if (
				input.phase === "replacement" &&
				decision.gas !== undefined &&
				decision.gas !== proposed.gas
			)
				throw new InvalidTransactionError({ field: "gas", reason: "mismatch" });
			overridden ||=
				(decision.gas !== undefined && decision.gas !== proposed.gas) ||
				!!(decision.fees && !sameFees(decision.fees, proposed.fees));
			proposed = {
				...proposed,
				gas: decision.gas ?? proposed.gas,
				fees: decision.fees ?? proposed.fees,
			};
		}
		if (!overridden) return { action: "approve", fees: proposed.fees, gas: proposed.gas };
		for (const policy of this.policies) {
			const feeCap =
				proposed.fees.type === "legacy" ? proposed.fees.gasPrice : proposed.fees.maxFeePerGas;
			const decision = await policy.evaluate({
				...input,
				proposed,
				executionFeeBoundWei: proposed.gas * feeCap,
			});
			if (decision.action !== "approve") return decision;
			if (decision.gas !== undefined && decision.gas !== proposed.gas)
				return { action: "reject", reason: "Gas policies disagree on the final gas limit" };
			if (decision.fees && !sameFees(decision.fees, proposed.fees))
				return { action: "reject", reason: "Gas policies disagree on the final fees" };
		}
		return { action: "approve", fees: proposed.fees, gas: proposed.gas };
	}
}

function sameFees(left: ResolvedFees, right: ResolvedFees): boolean {
	if (left.type === "legacy" && right.type === "legacy") return left.gasPrice === right.gasPrice;
	if (left.type === "eip1559" && right.type === "eip1559")
		return (
			left.maxFeePerGas === right.maxFeePerGas &&
			left.maxPriorityFeePerGas === right.maxPriorityFeePerGas
		);
	return false;
}

interface FundingPauseState {
	readonly pause: WalletPause;
	pending: boolean;
	safe: boolean;
}
const fundingPauses = new WeakMap<Operation, FundingPauseState>();

function resumeSafe(op: Operation, state: FundingPauseState): void {
	if (!state.safe || state.pending) return;
	fundingPauses.delete(op);
	resumeFunding(op.runtime, state.pause);
}

/** Release funding ownership only after N has a safe broadcast or cleanup disposition. */
export function settleFundingPause(runtime: Runtime, op: Operation): void {
	const state = fundingPauses.get(op);
	if (!state) return;
	if (runtime.operations.get(op.id) !== op) return;
	const record = runtime.store.get({ operationId: op.id });
	if (!record || (!record.submitted && !record.expired && !terminal(record))) return;
	state.safe = true;
	resumeSafe(op, state);
}

function feeCapOf(fees: ResolvedFees): bigint {
	return fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
}

export async function fundOperation(runtime: Runtime, op: Operation): Promise<boolean> {
	const record = op.record();
	if (!record.intent || possiblyAccepted(record.exposures)) return false;
	const { value, gas, fees } = record.intent;
	return requestOperationFunding(runtime, op, value + gas * feeCapOf(fees));
}

/** Funding never touches the nonce, so an earlier acceptance does not block it. */
export async function fundReplacement(
	runtime: Runtime,
	op: Operation,
	attempt: InternalSignedAttempt,
): Promise<boolean> {
	const { value, gas, fees } = attempt.transaction;
	return requestOperationFunding(runtime, op, value + gas * feeCapOf(fees));
}

async function requestOperationFunding(
	runtime: Runtime,
	op: Operation,
	requiredBalanceWei: bigint,
): Promise<boolean> {
	const record = op.record();
	const pause = walletPause(op, "funding");
	holdFundingPause(runtime, pause);
	fundingPauses.set(op, { pause, pending: false, safe: false });
	op.releaseGate();
	for (const hook of runtime.plugins.hooks) {
		op.ensureLive();
		const request = hook.onFundingRequired?.bind(hook);
		if (!request) continue;
		const result = await requestFunding(op, pause, () =>
			request({
				operationId: op.id,
				wallet: record.wallet,
				requiredBalanceWei,
				control: op.scope.control,
			}),
		);
		if (result.kind === "unknown") {
			watchFunding(runtime, pause, result.ref);
			fundingPauses.delete(op);
			return false;
		}
		if (result.kind === "funded") {
			return true;
		}
	}
	return false;
}
async function requestFunding(
	op: Operation,
	pause: WalletPause,
	action: () => Promise<FundingDecision>,
): Promise<FundingDecision> {
	let pending: Promise<FundingDecision> | undefined;
	const state = fundingPauses.get(op);
	try {
		if (state) state.pending = true;
		pending = action();
		const result = await op.wait(pending);
		if (state) state.pending = false;
		return result;
	} catch (error) {
		if (pending) observePending(op, pause, pending);
		else if (error instanceof SubmissionUnknownError) {
			watchFunding(op.runtime, pause, error.ref);
			fundingPauses.delete(op);
		} else if (state) state.pending = false;
		throw error;
	}
}

function observePending(
	op: Operation,
	pause: WalletPause,
	pending: Promise<FundingDecision>,
): void {
	void pending
		.then(
			(result) =>
				settlePendingFunding(op, pause, result.kind === "unknown" ? result.ref : undefined),
			(error: unknown) =>
				settlePendingFunding(
					op,
					pause,
					error instanceof SubmissionUnknownError ? error.ref : undefined,
				),
		)
		.catch((error) => op.runtime.observers.report(error, "funding-reconciliation"));
}

/** A late funding outcome with an unknown ref keeps the pause until that funding settles. */
function settlePendingFunding(
	op: Operation,
	pause: WalletPause,
	unknownRef: SubmissionRef | undefined,
): void {
	const state = fundingPauses.get(op);
	if (state) state.pending = false;
	if (unknownRef) {
		watchFunding(op.runtime, pause, unknownRef);
		fundingPauses.delete(op);
		return;
	}
	if (state) resumeSafe(op, state);
}

export function snapshotControlHooks(hooks: ControlHooks): ControlHooks {
	return Object.freeze({
		beforeSign: hooks.beforeSign?.bind(hooks),
		beforeBroadcast: hooks.beforeBroadcast?.bind(hooks),
		onFundingRequired: hooks.onFundingRequired?.bind(hooks),
	});
}
