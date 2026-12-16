import { DeadlineExceededError, ReplacementLimitError } from "../error-classes.js";
import { RpcRequestError } from "../error-rpc.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import { applyBroadcastResult, broadcastAttempt, checkpoint } from "./broadcast.js";
import type { Operation, Runtime } from "./operation.js";
import { exposed, terminal } from "./operation.js";
import { settleFundingPause } from "./plugins.js";
import { enterGate } from "./send-pipeline.js";
import { failOperation } from "./settle-failure.js";

const MAX_CONSECUTIVE_SLEEP_FAILURES = 3;
const BROADCAST_RESERVE_MIN_MS = 2_000;
const BROADCAST_RESERVE_FRACTION = 0.25;

export async function maintenanceLoop(runtime: Runtime): Promise<void> {
	let sleepFailures = 0;
	while (!runtime.sealed) {
		const slept = await waitForSweep(runtime);
		sleepFailures = slept ? 0 : sleepFailures + 1;
		if (runtime.sealed || sleepFailures >= MAX_CONSECUTIVE_SLEEP_FAILURES) return;
		if (slept) sweep(runtime);
	}
}
async function waitForSweep(runtime: Runtime): Promise<boolean> {
	try {
		await runtime.clock.sleep({
			durationMs: Math.min(
				runtime.config.replacement.repairIntervalMs,
				runtime.config.confirmationPollIntervalMs,
			),
			signal: runtime.root.signal,
		});
		return true;
	} catch (error) {
		if (!runtime.sealed) runtime.observers.report(error, "maintenance");
		return false;
	}
}
function sweep(runtime: Runtime): void {
	try {
		runtime.store.prune();
	} catch (error) {
		runtime.observers.report(error, "prune");
	}
	for (const op of runtime.operations.values()) scheduleSafely(runtime, op);
}
function scheduleSafely(runtime: Runtime, op: Operation): void {
	try {
		scheduleRepair(runtime, op);
	} catch (error) {
		runtime.observers.report(error, "repair-schedule");
	}
}
export function expediteRepair(runtime: Runtime, op: Operation): void {
	op.nextRepairAtMs = runtime.clock.now();
	scheduleSafely(runtime, op);
}
function scheduleRepair(runtime: Runtime, op: Operation): void {
	if (op.working || runtime.clock.now() < op.nextRepairAtMs) return;
	const record = op.record();
	if (terminal(record) || record.state.phase === "included") return;
	if (!op.cleanupOnly && !exposed(record)) return;
	op.working = true;
	op.nextRepairAtMs = runtime.clock.now() + runtime.config.replacement.repairIntervalMs;
	const work = op.cleanupOnly
		? op.serialize(() => failOperation(runtime, op, undefined))
		: op.withScope(
				{
					stage: "broadcast",
					timeoutMs: runtime.config.broadcastRetry.timeoutMs,
					background: true,
				},
				() => repair(runtime, op),
			);
	const task = work
		.catch((error) => runtime.observers.report(error, "repair"))
		.finally(() => {
			settleFundingPause(runtime, op);
			op.releaseGate();
			op.scope.dispose();
			op.working = false;
			runtime.tasks.delete(task);
			runtime.progress.resolve();
		});
	op.trackTask(task);
}
async function repair(runtime: Runtime, op: Operation): Promise<void> {
	const record = op.record();
	let attempt = record.attempts[record.attempts.length - 1];
	if (!attempt || !record.reservation) return;
	const replacementDue =
		op.checkpointed.has(attempt.hash) &&
		(op.forceReplacement ||
			runtime.clock.now() - attempt.createdAtMs >= runtime.config.replacement.afterMs);
	if (replacementDue && record.replacementsCreated >= runtime.config.replacement.maxReplacements)
		reportReplacementLimit(op, new ReplacementLimitError({ operationId: op.id, reason: "count" }));
	else if (replacementDue) attempt = (await replacement(runtime, op)) ?? attempt;
	if (!op.gate) await enterGate(runtime, op, record.expired ? "repair" : "replacement");
	const current = op.record();
	if (current.state.phase === "included" || terminal(current)) return;
	if (!op.checkpointed.has(attempt.hash)) await checkpoint(runtime, op, attempt);
	const result = await broadcastAttempt(runtime, op, attempt);
	op.forceReplacement = false;
	await applyBroadcastResult(runtime, op, result);
}
async function replacement(runtime: Runtime, op: Operation) {
	const record = op.record();
	if (!record.reservation || !record.intent) return;
	const signer = [
		...runtime.config.wallets,
		...(runtime.config.treasury ? [runtime.config.treasury] : []),
	].find((item) => item.address.toLowerCase() === record.wallet.address.toLowerCase());
	if (!signer) return;
	const context = {
		family: record.attempts,
		exposures: record.exposures,
		replacementsCreated: record.replacementsCreated,
	};
	try {
		const quoted = await op.wait(
			runtime.preparer.quote({
				operationId: op.id,
				wallet: record.wallet,
				request: {
					to: record.intent.to,
					data: record.intent.data,
					value: record.intent.value,
					gas: record.intent.gas,
					fees: record.intent.fees,
				},
				replacement: context,
				control: quoteControl(runtime, op),
			}),
		);
		// Quote and policy waits stay outside the wallet gate. docs/design/reliability.md §0 A1.
		await enterGate(runtime, op, record.expired ? "repair" : "replacement");
		const current = op.record();
		if (current.state.phase === "included" || terminal(current)) return;
		return await op.wait(
			runtime.preparer.prepareReplacement({
				quoted,
				reservation: record.reservation,
				signer,
				...context,
				control: op.scope.control,
			}),
		);
	} catch (error) {
		if (error instanceof ReplacementLimitError) {
			reportReplacementLimit(op, error);
			return;
		}
		// Quote reads exhausted their share of the window: rebroadcast the existing attempt instead.
		if (quoteReadExhausted(runtime, op, error)) return;
		throw error;
	}
}

/** Quote retries stop early so the broadcast keeps max(2 s, 25%) of the window. */
function quoteControl(runtime: Runtime, op: Operation): OperationControl {
	const { signal, deadlineMs } = op.scope.control;
	const reserveMs = Math.max(
		BROADCAST_RESERVE_MIN_MS,
		runtime.config.broadcastRetry.timeoutMs * BROADCAST_RESERVE_FRACTION,
	);
	return { signal, deadlineMs: deadlineMs - reserveMs };
}

function quoteReadExhausted(runtime: Runtime, op: Operation, error: unknown): boolean {
	if (!(error instanceof RpcRequestError || error instanceof DeadlineExceededError)) return false;
	return op.scope.control.deadlineMs > runtime.clock.now();
}

function reportReplacementLimit(op: Operation, error: ReplacementLimitError): void {
	const reason = error.details.reason === "absolute-cap" ? "absolute-cap" : "replacement-limit";
	if (op.reportedReplacementLimits.has(reason)) return;
	op.reportedReplacementLimits.add(reason);
	op.runtime.observers.report(error, "replacement", { operationId: op.id, reason });
}
