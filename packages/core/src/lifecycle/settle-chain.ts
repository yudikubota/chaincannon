import type { Hash } from "viem";
import type { ConfirmationObservation } from "../interfaces/confirmation-tracker.js";
import type { EndpointIdentity, InternalInclusionEvidence } from "../lifecycle-types.js";
import { finalEvent, logEntry, notifyReplacement } from "./observers.js";
import type { Operation, Runtime } from "./operation.js";
import { reference, refreshTracking, terminal, walletPause } from "./operation.js";
import { settleFundingPause } from "./plugins.js";
import { publicInclusion } from "./public-time.js";
import { quarantine } from "./settle-failure.js";

export async function applyObservation(
	runtime: Runtime,
	observation: ConfirmationObservation,
): Promise<void> {
	const op = runtime.operations.get(observation.operationId);
	if (!op || runtime.sealed) return;
	await op.serialize(async () => {
		const record = op.record();
		if (terminal(record) || runtime.sealed) return;
		if (observation.expectedRevision !== record.revision) {
			refreshTracking(runtime, record);
			return;
		}
		if (observation.kind === "expired") {
			if (op.cleanupOnly) return;
			await quarantine(runtime, op, "tracking-deadline");
			return;
		}
		if (!reference(record).hashes.includes(observation.hash)) return;
		if (observation.kind === "reorg") {
			await reopen(runtime, op, observation);
			return;
		}
		await include(runtime, op, observation.evidence);
		if (observation.kind !== "final" || runtime.closed) return;
		const current = op.record();
		if (!current.reservation) return;
		await runtime.ledger.settle({
			reservation: current.reservation,
			evidence: observation.evidence,
		});
		if (runtime.closed) return;
		const final = op.patch({
			state: { phase: "final", ref: reference(current), finality: observation.evidence },
			timing: {
				...current.timing,
				finalizedAtMs: runtime.clock.now(),
				finalizedAtEpochMs: runtime.clock.epochMs(),
			},
		});
		finish(runtime, op);
		op.submitted.resolve(reference(final));
		const event = finalEvent(final, runtime.timeAnchor);
		const entry = logEntry(final, runtime.timeAnchor);
		for (const attempt of final.attempts) {
			if (attempt.hash === event.hash) continue;
			notifyReplacement(runtime, {
				record: final,
				hash: event.hash,
				previousHash: attempt.hash,
				reason: "sibling-finalized",
			});
		}
		if (event.finality.receipt.status === 1)
			runtime.observers.publish("confirmed", event, (snapshot) =>
				runtime.hooks.onTxConfirmed(entry, snapshot),
			);
		else
			runtime.observers.publish("reverted", event, (snapshot) =>
				runtime.hooks.onTxReverted(entry, snapshot),
			);
		for (const policy of runtime.plugins.policies)
			void Promise.resolve()
				.then(() =>
					policy.onConfirmed?.({
						operationId: op.id,
						gasUsed: event.finality.receipt.gasUsed,
						effectiveGasPrice: event.finality.receipt.effectiveGasPrice,
					}),
				)
				.catch((error) => runtime.observers.report(error, "gasPolicy"));
	});
}
async function include(
	runtime: Runtime,
	op: Operation,
	evidence: InternalInclusionEvidence,
): Promise<void> {
	let record = op.record();
	if (!record.reservation) return;
	if (
		record.state.phase === "included" &&
		record.state.inclusion.receipt.blockHash === evidence.receipt.blockHash
	)
		return;
	await runtime.ledger.markIncluded({ reservation: record.reservation, evidence });
	if (runtime.closed) return;
	record = op.patch({
		state: { phase: "included", ref: reference(record), inclusion: evidence },
		timing: {
			...record.timing,
			includedAtMs: runtime.clock.now(),
			includedAtEpochMs: runtime.clock.epochMs(),
		},
	});
	runtime.admission.resume(walletPause(op, "quarantine"));
	accepted(runtime, op, evidence);
	record = op.record();
	const event = {
		operationId: op.id,
		revision: record.revision,
		ref: reference(record),
		hash: evidence.receipt.transactionHash,
		late: record.expired,
		runId: record.runId,
		inclusion: publicInclusion({ evidence, anchor: runtime.timeAnchor }),
	};
	runtime.observers.publish("included", event, (snapshot) =>
		runtime.hooks.onTxIncluded(logEntry(record, runtime.timeAnchor), snapshot),
	);
}
async function reopen(
	runtime: Runtime,
	op: Operation,
	observation: Extract<ConfirmationObservation, { kind: "reorg" }>,
): Promise<void> {
	const record = op.record();
	if (!record.reservation) return;
	await runtime.ledger.reopen({
		reservation: record.reservation,
		previousInclusion: observation.previous,
		quarantined: record.expired,
	});
	if (runtime.closed) return;
	op.patch({
		state: { phase: "broadcast", ref: reference(record), outcome: "accepted" },
		timing: { ...record.timing, includedAtMs: undefined, includedAtEpochMs: undefined },
	});
	if (record.expired) runtime.admission.pause(walletPause(op, "quarantine"));
	if (observation.current) await include(runtime, op, observation.current);
}

export function accepted(
	runtime: Runtime,
	op: Operation,
	endpoint: EndpointIdentity & { readonly hash?: Hash },
): void {
	let record = op.record();
	if (record.submitted || terminal(record)) return;
	const state =
		record.state.phase === "included"
			? record.state
			: { phase: "broadcast" as const, ref: reference(record), outcome: "accepted" as const };
	record = op.patch({
		submitted: true,
		state,
		timing: {
			...record.timing,
			acceptedAtMs: runtime.clock.now(),
			acceptedAtEpochMs: runtime.clock.epochMs(),
		},
	});
	op.releaseGate();
	op.submitted.resolve(reference(record));
	const entry = logEntry(record, runtime.timeAnchor);
	const latency = runtime.clock.now() - (record.firstBroadcastAtMs ?? record.createdAtMs);
	const hash =
		record.state.phase === "included"
			? record.state.inclusion.receipt.transactionHash
			: (endpoint.hash ?? record.attempts[record.attempts.length - 1]?.hash);
	if (!hash) return;
	runtime.observers.publish(
		"submitted",
		{
			operationId: op.id,
			revision: record.revision,
			ref: reference(record),
			hash,
			late: record.expired,
			runId: record.runId,
			endpoint: Object.freeze({
				endpointId: endpoint.endpointId,
				endpointLabel: endpoint.endpointLabel,
			}),
			submitLatencyMs: latency,
			broadcastInvocationCount: entry.broadcastInvocationCount,
		},
		() => runtime.hooks.onTxSubmitted(entry, latency),
	);
}
export function finish(runtime: Runtime, op: Operation): void {
	op.releaseGate();
	op.lease.release();
	op.scope.cancel("caller");
	op.scope.dispose();
	runtime.tracker.untrack({ operationId: op.id });
	runtime.admission.resume(walletPause(op, "quarantine"));
	runtime.admission.resume(walletPause(op, "nonce-gap"));
	runtime.admission.resume(walletPause(op, "nonce-conflict"));
	settleFundingPause(runtime, op);
	runtime.operations.delete(op.id);
	runtime.progress.resolve();
}
