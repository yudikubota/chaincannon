import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import type { NonceKey, NonceReservation } from "../nonce-ledger-types.js";

export interface ControlContext {
	readonly operationId?: string;
	readonly stage: "admission" | "preparation";
}

/** Chain-qualified, lowercase key; docs/design/reliability.md §2. */
export function nonceKey(wallet: WalletIdentity): NonceKey {
	return `nonce:${wallet.chainId}:0x${wallet.address.slice(2).toLowerCase()}`;
}

export function assertSameWallet(expected: WalletIdentity, actual: WalletIdentity): void {
	if (nonceKey(expected) === nonceKey(actual)) return;
	throw new InvalidTransactionError({ field: "wallet", reason: "mismatch" });
}

/** Callers must hand back the exact reservation they were issued. */
export function assertReservationMatches(owned: NonceReservation, input: NonceReservation): void {
	assertSameWallet(owned, input);
	if (owned.operationId !== input.operationId) throw mismatch("operationId");
	if (owned.nonce !== input.nonce) throw mismatch("nonce");
}

export function assertControlActive(
	control: OperationControl,
	clock: Clock,
	context: ControlContext,
): void {
	if (control.signal.aborted) {
		throw new OperationCancelledError({
			operationId: context.operationId,
			stage: context.stage,
			reason: "caller",
		});
	}
	if (clock.now() < control.deadlineMs) return;
	throw new DeadlineExceededError({
		operationId: context.operationId,
		stage: context.stage,
		deadlineMs: control.deadlineMs,
	});
}

function mismatch(field: string): InvalidTransactionError {
	return new InvalidTransactionError({ field, reason: "mismatch" });
}
