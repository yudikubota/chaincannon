import { InvalidTransactionError } from "../error-classes.js";
import type { AttemptInvocation, BroadcastEvidence, BroadcastInput } from "../rpc-types.js";
import { checkControl, safeCause } from "./async-control.js";
import { recordEvidence, recordInvocation } from "./broadcast-exposure.js";
import type { Operation, Runtime } from "./operation.js";
import { reference, stampUpdated, terminal } from "./operation.js";
import { accepted } from "./settle-chain.js";

type BroadcastCallbacks = Pick<BroadcastInput, "beforeInvoke" | "onInvoked" | "onEvidence"> & {
	abandon(error: unknown): Promise<void>;
};

/** Coordinator exposure commit and transport handoff remain serialized in this one adapter. */
export function broadcastCallbacks(runtime: Runtime, op: Operation): BroadcastCallbacks {
	const control = op.scope.control;
	let lastCountedInvocationId: string | undefined;
	return {
		beforeInvoke: (invocation) => beforeInvoke(runtime, op, control, invocation),
		onInvoked: (invocation) => {
			checkControl(runtime.clock, control, "broadcast");
			op.ensureLive();
			if (lastCountedInvocationId === invocation.invocationId)
				throw new InvalidTransactionError({ field: "invocation.count", reason: "mismatch" });
			countTransportInvocation(runtime, op, invocation);
			lastCountedInvocationId = invocation.invocationId;
		},
		onEvidence: (evidence) => op.serialize(() => onEvidence(runtime, op, evidence)),
		abandon: (error) => op.serialize(() => abandonInvocation(runtime, op, error)),
	};
}

async function beforeInvoke(
	runtime: Runtime,
	op: Operation,
	control: BroadcastInput["control"],
	invocation: AttemptInvocation,
): Promise<void> {
	await op.serialize(async () => {
		checkControl(runtime.clock, control, "broadcast");
		op.ensureLive();
		const current = op.record();
		if (!current.reservation || terminal(current) || current.state.phase === "included")
			throw new InvalidTransactionError({ field: "broadcast", reason: "mismatch" });
		const first = current.firstBroadcastAtMs ?? runtime.clock.now();
		op.patch({
			state: { phase: "broadcast", ref: reference(current), outcome: "ambiguous" },
			exposures: recordInvocation(current.exposures, invocation),
			firstBroadcastAtMs: first,
			trackingDeadlineMs: current.trackingDeadlineMs ?? first + runtime.config.trackingTimeoutMs,
			timing: {
				...current.timing,
				firstBroadcastAtEpochMs: current.timing.firstBroadcastAtEpochMs ?? runtime.clock.epochMs(),
			},
		});
		await runtime.ledger.commit({ reservation: current.reservation, invocation });
		checkControl(runtime.clock, control, "broadcast");
		op.ensureLive();
	});
}

function countTransportInvocation(
	runtime: Runtime,
	op: Operation,
	invocation: AttemptInvocation,
): void {
	const current = op.record();
	if (
		terminal(current) ||
		!current.exposures.some(
			(item) =>
				item.hash === invocation.hash &&
				item.pendingInvocation?.invocationId === invocation.invocationId,
		)
	)
		throw new InvalidTransactionError({ field: "invocation.count", reason: "mismatch" });
	const exposures = current.exposures.map((item) =>
		item.hash === invocation.hash
			? {
					...item,
					broadcastInvocationCount: Math.min(
						Number.MAX_SAFE_INTEGER,
						(item.broadcastInvocationCount ?? 0) + 1,
					),
				}
			: item,
	);
	runtime.store.transition({
		operationId: op.id,
		expectedRevision: current.revision,
		next: { ...current, exposures, timing: stampUpdated(runtime, current.timing) },
	});
}

async function onEvidence(
	runtime: Runtime,
	op: Operation,
	evidence: BroadcastEvidence,
): Promise<void> {
	if (runtime.sealed || runtime.operations.get(op.id) !== op) return;
	const current = op.record();
	if (terminal(current) || !current.reservation) return;
	await runtime.ledger.recordBroadcastResult({ reservation: current.reservation, evidence });
	if (runtime.sealed) return;
	op.patch({ exposures: recordEvidence(op.record().exposures, evidence) });
	if (evidence.kind === "accepted") accepted(runtime, op, evidence);
	if (evidence.kind === "rejected" && evidence.rejection.code === "gas-underpriced")
		runtime.preparer.invalidateFees(runtime.config.chainId);
}

async function abandonInvocation(runtime: Runtime, op: Operation, error: unknown): Promise<void> {
	if (runtime.sealed || runtime.operations.get(op.id) !== op) return;
	const record = op.record();
	const pending = record.exposures.find((item) => item.pendingInvocation)?.pendingInvocation;
	if (!pending || !record.reservation || terminal(record)) return;
	const evidence: BroadcastEvidence = { ...pending, kind: "unknown", cause: safeCause(error) };
	await runtime.ledger.recordBroadcastResult({ reservation: record.reservation, evidence });
	if (!runtime.closed) op.patch({ exposures: recordEvidence(op.record().exposures, evidence) });
}
