import { DuplicateOperationError } from "../error-classes.js";
import { canRetryOperation } from "../operation-retry.js";
import { ownsFundingPause } from "./funding-watch.js";
import type { Runtime } from "./operation.js";
import { reference } from "./operation.js";

const pendingIds = new WeakMap<Runtime, Set<string>>();

/** Retained and admission-in-progress IDs take precedence over lifecycle failures. */
export function assertOperationIdAvailable(
	runtime: Runtime | undefined,
	operationId: string,
): void {
	if (!runtime) return;
	const retained = runtime.store.get({ operationId });
	const hasRef =
		retained &&
		((retained.reservation && retained.attempts.length > 0) ||
			retained.state.phase === "final" ||
			((retained.state.phase === "rejected" ||
				retained.state.phase === "failed-before-broadcast") &&
				retained.state.failure.ref));
	if (
		(retained && !canRetryOperation(retained)) ||
		runtime.operations.has(operationId) ||
		pendingIds.get(runtime)?.has(operationId) ||
		ownsFundingPause(runtime, operationId)
	)
		throw new DuplicateOperationError({
			operationId,
			ref: hasRef ? reference(retained) : undefined,
		});
}

/** Owns an ID until its preparing store record exists, including time queued in admission. */
export function claimOperationId(runtime: Runtime, operationId: string): () => void {
	assertOperationIdAvailable(runtime, operationId);
	const pending = pendingIds.get(runtime) ?? new Set<string>();
	pending.add(operationId);
	pendingIds.set(runtime, pending);
	return () => pending.delete(operationId);
}
