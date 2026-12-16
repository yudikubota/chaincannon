import type { Hash } from "viem";
import { InvalidTransactionError, UnsafeNonceReleaseError } from "../error-classes.js";
import type { InternalFinalityEvidence, InternalInclusionEvidence } from "../lifecycle-types.js";
import type { ReopenReservation } from "../nonce-ledger-types.js";
import type { AttemptInvocation, BroadcastEvidence } from "../rpc-types.js";
import { isReleasable, recordEvidence, recordInvocation } from "./nonce-ledger-exposure.js";
import { ownedCopy } from "./nonce-ledger-owned.js";
import type { ReservationEntry, WalletNonceState } from "./nonce-ledger-wallet.js";

// All functions run inside the wallet's mutation queue.

/** Possible exposure is recorded before the RPC invocation; docs/design/reliability.md §3 step 4. */
export function commitInvocation(
	wallet: WalletNonceState,
	entry: ReservationEntry,
	invocation: AttemptInvocation,
): void {
	const current = entry.exposures.get(invocation.hash);
	const next = recordInvocation(current, invocation);
	if (next === current) return;
	entry.exposures.set(invocation.hash, ownedCopy(next));
	if (entry.state === "reserved") entry.state = "exposed";
	entry.evidenceRevision = wallet.bump();
	entry.lastCommit = { invocationId: invocation.invocationId, revision: entry.evidenceRevision };
}

export function recordResult(
	wallet: WalletNonceState,
	entry: ReservationEntry,
	evidence: BroadcastEvidence,
): void {
	const current = entry.exposures.get(evidence.hash);
	const next = recordEvidence(current, evidence);
	if (next === current) return;
	const completesPending = current?.pendingInvocation?.invocationId === evidence.invocationId;
	entry.exposures.set(evidence.hash, ownedCopy(next));
	if (entry.state === "reserved") entry.state = "exposed";
	const revision = wallet.bump();
	// Only completion of the current invocation is newer evidence; replays and stragglers are not.
	if (!completesPending) return;
	entry.evidenceRevision = revision;
	if (evidence.kind === "accepted" && committedAfterGap(entry, evidence)) entry.gap = false;
}

/** Positive acceptance restores continuity only for an attempt sent after the gap; docs/design/reliability.md §2. */
function committedAfterGap(entry: ReservationEntry, evidence: BroadcastEvidence): boolean {
	const commit = entry.lastCommit;
	return commit?.invocationId === evidence.invocationId && commit.revision > entry.gapRevision;
}

/** Throws without mutating when any invocation could have been accepted. */
export function releaseEntry(wallet: WalletNonceState, entry: ReservationEntry): void {
	const unexposedState = entry.state === "reserved" || entry.state === "exposed";
	if (!unexposedState || !isReleasable(entry.exposures.values())) {
		const { reservationId, operationId } = entry.reservation;
		throw new UnsafeNonceReleaseError({ wallet: wallet.wallet, reservationId, operationId });
	}
	wallet.remove(entry, true);
}

/** Inclusion clears quarantine, conflict, and gap pauses; docs/design/reliability.md §0 A3. */
export function includeEntry(
	wallet: WalletNonceState,
	entry: ReservationEntry,
	evidence: InternalInclusionEvidence,
): void {
	assertKnownHash(entry, evidence.receipt.transactionHash);
	entry.state = "included";
	entry.inclusion = ownedCopy(evidence);
	entry.conflicted = false;
	entry.gap = false;
	entry.evidenceRevision = wallet.bump();
}

/** Ignores reopen requests for an inclusion that has since moved. */
export function reopenEntry(
	wallet: WalletNonceState,
	entry: ReservationEntry,
	input: ReopenReservation,
): void {
	if (entry.state !== "included" || !entry.inclusion) return;
	if (!sameInclusion(entry.inclusion, input.previousInclusion)) return;
	entry.state = input.quarantined ? "quarantined" : "exposed";
	entry.inclusion = undefined;
	entry.evidenceRevision = wallet.bump();
}

/** Consumes the nonce permanently and prunes the entry; docs/design/reliability.md §2 watermark. */
export function settleEntry(
	wallet: WalletNonceState,
	entry: ReservationEntry,
	evidence: InternalFinalityEvidence,
): void {
	assertKnownHash(entry, evidence.receipt.transactionHash);
	if (evidence.receipt.blockHash !== evidence.canonicalBlockHash) {
		throw new InvalidTransactionError({ field: "canonicalBlockHash", reason: "mismatch" });
	}
	wallet.remove(entry, false);
	wallet.markFinalized(entry.reservation.nonce);
}

/** Quarantine keeps nonce ownership; only settlement or reorg handling changes it. */
export function quarantineEntry(wallet: WalletNonceState, entry: ReservationEntry): void {
	entry.state = "quarantined";
	wallet.bump();
}

function assertKnownHash(entry: ReservationEntry, hash: Hash): void {
	if (entry.exposures.has(hash)) return;
	throw new InvalidTransactionError({ field: "hash", reason: "mismatch" });
}

function sameInclusion(
	current: InternalInclusionEvidence,
	previous: InternalInclusionEvidence,
): boolean {
	return (
		current.receipt.transactionHash === previous.receipt.transactionHash &&
		current.receipt.blockHash === previous.receipt.blockHash
	);
}
