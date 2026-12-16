import { OperationCancelledError, UnreconciledWalletError } from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { RpcExecutor } from "../interfaces/rpc-executor.js";
import type { InitializeWallet } from "../nonce-ledger-types.js";
import type { ChainCounters } from "./nonce-ledger-wallet.js";

export interface StartupReadDeps {
	readonly rpc: RpcExecutor;
	readonly clock: Clock;
	readonly pollIntervalMs: number;
}

interface StartupWait {
	readonly deps: StartupReadDeps;
	readonly input: InitializeWallet;
	readonly startedAtMs: number;
}

/**
 * Reads latest/pending until no foreign pending work remains. "wait" polls until
 * `control.deadlineMs` (the tracking timeout); "error" rejects at once. docs/design/reliability.md §0 A2.
 */
export async function readSettledCounters(
	deps: StartupReadDeps,
	input: InitializeWallet,
): Promise<ChainCounters> {
	const wait: StartupWait = { deps, input, startedAtMs: deps.clock.now() };
	let counters = await readCounters(deps.rpc, input);
	while (counters.pending > counters.latest) {
		if (input.startupPending === "error" || remainingMs(wait) <= 0) {
			throw unreconciled(wait, counters);
		}
		await sleepOrCancel(
			deps.clock,
			input.control,
			Math.min(deps.pollIntervalMs, remainingMs(wait)),
		);
		if (remainingMs(wait) <= 0) throw unreconciled(wait, counters);
		counters = await pollCounters(wait, counters);
	}
	return counters;
}

/** A read that fails once the wait budget is spent still reports the gap last observed. */
async function pollCounters(wait: StartupWait, last: ChainCounters): Promise<ChainCounters> {
	try {
		return await readCounters(wait.deps.rpc, wait.input);
	} catch (error) {
		if (remainingMs(wait) <= 0 && !wait.input.control.signal.aborted) {
			throw unreconciled(wait, last);
		}
		throw error;
	}
}

async function readCounters(rpc: RpcExecutor, input: InitializeWallet): Promise<ChainCounters> {
	throwIfAborted(input.control);
	const { chainId, address } = input.wallet;
	const routing = { chainId, wallet: address };
	const [latest, pending] = await Promise.all([
		rpc.read({
			method: "eth_getTransactionCount",
			params: [address, "latest"],
			routing,
			control: input.control,
		}),
		rpc.read({
			method: "eth_getTransactionCount",
			params: [address, "pending"],
			routing,
			control: input.control,
		}),
	]);
	return { latest: latest.value, pending: pending.value };
}

async function sleepOrCancel(
	clock: Clock,
	control: OperationControl,
	durationMs: number,
): Promise<void> {
	try {
		await clock.sleep({ durationMs, signal: control.signal });
	} catch (error) {
		throwIfAborted(control);
		throw error;
	}
}

function remainingMs(wait: StartupWait): number {
	return wait.input.control.deadlineMs - wait.deps.clock.now();
}

function throwIfAborted(control: OperationControl): void {
	if (!control.signal.aborted) return;
	throw new OperationCancelledError({ stage: "initialization", reason: "caller" });
}

function unreconciled(wait: StartupWait, counters: ChainCounters): UnreconciledWalletError {
	const { input } = wait;
	const budgetMs = input.control.deadlineMs - wait.startedAtMs;
	return new UnreconciledWalletError({
		wallet: input.wallet,
		latestNonce: counters.latest,
		pendingNonce: counters.pending,
		timeoutMs: input.startupPending === "error" ? 0 : Math.max(0, budgetMs),
	});
}
