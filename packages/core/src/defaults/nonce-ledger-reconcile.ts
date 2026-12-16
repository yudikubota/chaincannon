import type { ReconciliationAction } from "../nonce-ledger-types.js";
import type { NonceObservation } from "../rpc-types.js";
import { isReleasable, needsRebroadcast } from "./nonce-ledger-exposure.js";
import type {
	PlanningCounters,
	ReservationEntry,
	WalletNonceState,
} from "./nonce-ledger-wallet.js";

/**
 * Applies the observation if fresh, then plans from the freshest stored counters, never the raw
 * input. Never resets reservations or lowers the frontier; docs/design/reliability.md §2 allocation and gap repair.
 */
export function planReconciliation(
	wallet: WalletNonceState,
	observation: NonceObservation,
	observedRevision: number,
): ReconciliationAction[] {
	wallet.applyObservation(observation, observedRevision);
	const counters = wallet.planningCounters();
	const actions: ReconciliationAction[] = [];
	for (const entry of wallet.sortedEntries()) {
		const action = actionFor(entry, counters);
		if (!action) continue;
		if (action.kind === "repair") markGap(entry, wallet.revision);
		actions.push(action);
	}
	return actions;
}

function actionFor(
	entry: ReservationEntry,
	counters: PlanningCounters,
): ReconciliationAction | undefined {
	if (entry.state === "included") return undefined;
	const { reservation } = entry;
	if (reservation.nonce < counters.latest) return consumedAction(entry);
	if (entry.state === "reserved") return undefined;
	// Absence in a mempool read before this evidence existed proves nothing.
	if (entry.evidenceRevision > counters.revision) return undefined;
	if (reservation.nonce < counters.pending) {
		entry.gap = false;
		return undefined;
	}
	if (!needsRebroadcast(entry.exposures.values())) return undefined;
	return { kind: "repair", reservation };
}

function markGap(entry: ReservationEntry, revision: number): void {
	entry.gap = true;
	entry.gapRevision = revision;
}

/** The chain used this nonce: look up our hashes, or flag a conflict if we never exposed it. */
function consumedAction(entry: ReservationEntry): ReconciliationAction {
	const neverExposed = entry.state === "reserved" || isReleasable(entry.exposures.values());
	if (!neverExposed) return { kind: "lookup", reservation: entry.reservation };
	entry.conflicted = true;
	return { kind: "conflict", reservation: entry.reservation };
}
