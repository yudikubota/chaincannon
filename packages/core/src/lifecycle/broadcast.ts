import { InvalidTransactionError } from "../error-classes.js";
import type { InternalSignedAttempt } from "../lifecycle-types.js";
import type { BroadcastResult } from "../rpc-types.js";
import { guarded } from "./async-control.js";
import { broadcastCallbacks } from "./broadcast-callbacks.js";
import { scheduleNonceGapRepair } from "./nonce-gap.js";
import { notifyReplacement } from "./observers.js";
import type { Operation, Runtime } from "./operation.js";
import { reference, terminal } from "./operation.js";
import { fundReplacement } from "./plugins.js";
import { publicRecovery } from "./public-time.js";
import { accepted, applyObservation } from "./settle-chain.js";
import { failOperation, quarantine } from "./settle-failure.js";

export { possiblyAccepted, recordEvidence, recordInvocation } from "./broadcast-exposure.js";

export async function broadcastAttempt(
	runtime: Runtime,
	op: Operation,
	attempt: InternalSignedAttempt,
): Promise<BroadcastResult> {
	op.ensureLive();
	if (!op.checkpointed.has(attempt.hash))
		throw new InvalidTransactionError({ field: "checkpoint", reason: "missing" });
	const control = op.scope.control;
	const record = op.record();
	const callbacks = broadcastCallbacks(runtime, op);
	try {
		return await guarded(
			runtime.broadcaster.broadcast({
				ref: reference(record),
				attempt,
				family: record.attempts,
				exposures: record.exposures,
				control,
				beforeInvoke: callbacks.beforeInvoke,
				onInvoked: callbacks.onInvoked,
				onEvidence: callbacks.onEvidence,
			}),
			control,
			"broadcast",
		);
	} catch (error) {
		await callbacks.abandon(error);
		throw error;
	}
}
export async function applyBroadcastResult(
	runtime: Runtime,
	op: Operation,
	result: BroadcastResult,
): Promise<void> {
	if (runtime.sealed || runtime.operations.get(op.id) !== op) return;
	if (
		result.outcome === "accepted" &&
		op.record().submitted &&
		result.evidence.at(-1)?.kind === "rejected"
	)
		reportPredecessor(runtime, op, result, "predecessor-rejected");
	if (result.outcome === "accepted" && result.inclusion)
		await applyObservation(runtime, {
			kind: "included",
			operationId: op.id,
			expectedRevision: op.record().revision,
			hash: result.hash,
			evidence: result.inclusion,
		});
	await op.serialize(async () => {
		const current = op.record();
		if (terminal(current) || current.state.phase === "included") return;
		if (result.outcome === "unknown") {
			await applyUnknown(runtime, op, result);
			return;
		}
		if (result.outcome === "definitively-rejected") {
			op.lastStage = "rejection";
			if (result.rejection.code === "nonce-too-high" && current.reservation)
				scheduleNonceGapRepair(runtime, {
					wallet: current.wallet,
					operationId: op.id,
					rejectedNonce: current.reservation.nonce,
				});
			await failOperation(runtime, op, result.rejection, "rpc-rejected");
			return;
		}
		accepted(runtime, op, {
			...(result.evidence[result.evidence.length - 1] ?? {
				endpointId: "reconciled",
				endpointLabel: "reconciled",
			}),
			hash: result.hash,
		});
	});
}

async function applyUnknown(
	runtime: Runtime,
	op: Operation,
	result: Extract<BroadcastResult, { outcome: "unknown" }>,
): Promise<void> {
	if (result.reason === "predecessor-rejected" || result.reason === "predecessor-accepted") {
		keepAcceptedFamily(op);
		reportPredecessor(runtime, op, result, result.reason);
		op.releaseGate();
		await fundIfInsufficient(runtime, op, result);
		return;
	}
	if (result.reason === "underpriced") {
		invalidateAndRepair(runtime, op);
		op.releaseGate();
		return;
	}
	await quarantine(
		runtime,
		op,
		result.reason === "nonce-conflict" ? "nonce-conflict" : "broadcast-budget",
	);
}

function keepAcceptedFamily(op: Operation): void {
	const current = op.record();
	if (current.state.phase === "broadcast" && current.submitted)
		op.patch({ state: { ...current.state, outcome: "accepted" } });
}

function reportPredecessor(
	runtime: Runtime,
	op: Operation,
	result: BroadcastResult,
	reason: "predecessor-rejected" | "predecessor-accepted",
): void {
	const last = result.evidence.at(-1);
	if (
		last?.kind === "rejected" &&
		(last.rejection.code === "replacement-underpriced" || last.rejection.code === "gas-underpriced")
	)
		invalidateAndRepair(runtime, op);
	runtime.observers.report(result, "broadcast", {
		operationId: op.id,
		reason,
	});
}

/** Replacement rejected for funds after an earlier acceptance: fund, then let the next pass rebroadcast. */
async function fundIfInsufficient(
	runtime: Runtime,
	op: Operation,
	result: BroadcastResult,
): Promise<void> {
	const last = result.evidence.at(-1);
	if (last?.kind !== "rejected" || last.rejection.code !== "insufficient-funds") return;
	if (op.lease.kind === "maintenance") return;
	const attempt = op.record().attempts.at(-1);
	if (!attempt) return;
	const funded = await op.withScope(
		{ stage: "tracking", timeoutMs: runtime.config.trackingTimeoutMs },
		() => fundReplacement(runtime, op, attempt),
	);
	if (funded) op.nextRepairAtMs = runtime.clock.now();
}

function invalidateAndRepair(runtime: Runtime, op: Operation): void {
	runtime.preparer.invalidateFees(runtime.config.chainId);
	op.forceReplacement = true;
	op.nextRepairAtMs = runtime.clock.now();
}

export async function checkpoint(
	runtime: Runtime,
	op: Operation,
	attempt: InternalSignedAttempt,
): Promise<void> {
	op.ensureLive();
	const record = await op.serialize(async () => {
		op.ensureLive();
		const previous = op.record();
		if (previous.state.phase === "included" || terminal(previous))
			throw new InvalidTransactionError({ field: "checkpoint", reason: "mismatch" });
		if (previous.attempts.some((item) => item.hash === attempt.hash)) return previous;
		const attempts = [...previous.attempts, attempt];
		const ref = { ...reference(previous), hashes: attempts.map((item) => item.hash) };
		const state =
			previous.state.phase === "dropped"
				? { ...previous.state, failure: { ...previous.state.failure, ref } }
				: previous.attempts.length
					? { phase: "broadcast" as const, ref, outcome: "ambiguous" as const }
					: { phase: "signed" as const, ref };
		return op.patch({ attempts, replacementsCreated: attempts.length - 1, state });
	});
	const storedAttempt = record.attempts.find((item) => item.hash === attempt.hash);
	if (!storedAttempt) throw new InvalidTransactionError({ field: "attempt", reason: "missing" });
	const recovery = publicRecovery(record, runtime.timeAnchor);
	op.lastStage = "checkpoint";
	op.setStage("checkpoint");
	for (const hook of runtime.plugins.hooks) {
		op.ensureLive();
		if (hook.beforeBroadcast)
			await op.wait(
				hook.beforeBroadcast({
					record: recovery,
					control: op.scope.control,
				}),
			);
	}
	op.ensureLive();
	const firstCheckpoint = !op.checkpointed.has(attempt.hash);
	op.checkpointed.add(attempt.hash);
	const previous =
		record.attempts[record.attempts.findIndex((item) => item.hash === attempt.hash) - 1];
	if (firstCheckpoint && previous)
		notifyReplacement(runtime, {
			record: op.record(),
			hash: attempt.hash,
			previousHash: previous.hash,
			reason: "fee-bump",
		});
}
