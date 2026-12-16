import type { OperationRecord } from "./transaction-store-types.js";

/** Terminal definite failures have finished nonce cleanup and may start again under the same ID. */
export function canRetryOperation(record: OperationRecord): boolean {
	if (record.state.phase !== "failed-before-broadcast" && record.state.phase !== "rejected")
		return false;
	if (record.submitted || record.expired) return false;
	return record.exposures.every(
		(item) =>
			!item.accepted &&
			!item.uncertain &&
			!item.pendingInvocation &&
			item.invocationCount === item.rejectionCount,
	);
}
