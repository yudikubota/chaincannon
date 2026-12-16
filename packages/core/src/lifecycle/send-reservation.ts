import { InvalidTransactionError, QuoteExpiredError } from "../error-classes.js";
import type { InternalSignedAttempt, QuotedTransaction } from "../lifecycle-types.js";
import type { Operation, Runtime } from "./operation.js";
import { failOperation } from "./settle-failure.js";

/** Own the reservation before any liveness check, including a late cancelled return. */
export async function reserveAndSign(
	runtime: Runtime,
	op: Operation,
	quoted: QuotedTransaction,
): Promise<InternalSignedAttempt | undefined> {
	op.reservationPending = true;
	let reserve: ReturnType<Runtime["ledger"]["reserve"]>;
	try {
		reserve = runtime.ledger.reserve({
			wallet: op.lease.wallet,
			operationId: op.id,
			control: op.scope.control,
		});
	} catch (error) {
		op.reservationPending = false;
		throw error;
	}
	const work = reserve.then(
		(reservation) => {
			if (runtime.closed) {
				void Promise.resolve()
					.then(() => runtime.ledger.releaseUnbroadcast({ reservation, reason: "cancelled" }))
					.catch((error: unknown) => runtime.observers.report(error, "late-reservation"));
				return reservation;
			}
			op.ownReservation(reservation);
			op.reservationPending = false;
			resumeLateCleanup(runtime, op);
			return reservation;
		},
		(error: unknown) => {
			if (!runtime.closed) {
				op.reservationPending = false;
				resumeLateCleanup(runtime, op);
			}
			throw error;
		},
	);
	const reservation = await op.wait(op.trackTask(work));
	try {
		op.patch({ reservation, state: { phase: "reserved", quoted, reservation } });
		op.ensureLive();
	} catch (error) {
		await op.releaseNonce("cancelled", reservation);
		throw error;
	}
	op.lastStage = "signing";
	op.setStage("signing");
	const signer = [
		...runtime.config.wallets,
		...(runtime.config.treasury ? [runtime.config.treasury] : []),
	].find((item) => item.address.toLowerCase() === reservation.address.toLowerCase());
	if (!signer) throw new InvalidTransactionError({ field: "signer", reason: "missing" });
	try {
		return await op.wait(
			runtime.preparer.prepare({ quoted, reservation, signer, control: op.scope.control }),
		);
	} catch (error) {
		if (!(error instanceof QuoteExpiredError)) throw error;
		await op.releaseNonce("preparation-failed", reservation);
		op.reservation = undefined;
		op.patch({ reservation: undefined, state: { phase: "prepared", quoted } });
		return undefined;
	}
}

function resumeLateCleanup(runtime: Runtime, op: Operation): void {
	if (!op.cleanupOnly) return;
	void op
		.serialize(() => failOperation(runtime, op, undefined))
		.catch((error: unknown) => runtime.observers.report(error, "late-reservation"));
}
