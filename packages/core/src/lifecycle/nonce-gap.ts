import { randomUUID } from "node:crypto";
import type { WalletPause } from "../interfaces/admission-controller.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import type { NonceReservation, ReconciliationAction } from "../nonce-ledger-types.js";
import { guarded } from "./async-control.js";
import type { Operation, Runtime } from "./operation.js";
import { exposed, refreshTracking, terminal, walletPause } from "./operation.js";
import { expediteRepair } from "./repair.js";

function sameWallet(left: WalletIdentity, right: WalletIdentity): boolean {
	return (
		left.chainId === right.chainId && left.address.toLowerCase() === right.address.toLowerCase()
	);
}

function liveOwner(runtime: Runtime, reservation: NonceReservation): Operation | undefined {
	const op = runtime.operations.get(reservation.operationId);
	if (!op || !sameWallet(op.lease.wallet, reservation)) return undefined;
	const record = runtime.store.get({ operationId: op.id });
	return record?.reservation?.reservationId === reservation.reservationId ? op : undefined;
}

function expediteEarlier(runtime: Runtime, wallet: WalletIdentity, nonce: number): void {
	for (const op of runtime.operations.values()) {
		const record = runtime.store.get({ operationId: op.id });
		if (!record?.reservation || !sameWallet(record.wallet, wallet)) continue;
		if (record.reservation.nonce >= nonce || terminal(record) || !exposed(record)) continue;
		expediteRepair(runtime, op);
	}
}

function dispatch(runtime: Runtime, actions: readonly ReconciliationAction[]): void {
	for (const action of actions) {
		const op = liveOwner(runtime, action.reservation);
		if (!op) continue;
		const record = runtime.store.get({ operationId: op.id });
		if (!record || terminal(record)) continue;
		if (action.kind === "repair") expediteRepair(runtime, op);
		else if (action.kind === "lookup") refreshTracking(runtime, record);
		else {
			runtime.admission.pause(walletPause(op, "nonce-conflict"));
			runtime.observers.report(action, "nonce-reconciliation", { operationId: op.id });
		}
	}
}

export interface NonceGapRefusal {
	readonly wallet: WalletIdentity;
	readonly operationId: string;
	readonly rejectedNonce: number;
}

/** The refusal returns promptly; the reconcile task owns a short `nonce-gap` pause meanwhile. */
export function scheduleNonceGapRepair(runtime: Runtime, refusal: NonceGapRefusal): void {
	if (runtime.sealed) return;
	const { wallet } = refusal;
	const pause: WalletPause = {
		wallet,
		operationId: refusal.operationId,
		leaseId: `nonce-gap-reconcile:${randomUUID()}`,
		reason: "nonce-gap",
	};
	runtime.admission.pause(pause);
	expediteEarlier(runtime, wallet, refusal.rejectedNonce);
	const { rpcTimeoutMs, rpcReadMaxAttempts, trackingTimeoutMs } = runtime.config;
	const scope = runtime.cancellation.create({
		parentSignal: runtime.root.signal,
		deadlineMs:
			runtime.clock.now() + Math.min(trackingTimeoutMs, rpcTimeoutMs * rpcReadMaxAttempts),
	});
	const task = reconcile(runtime, wallet, scope.control)
		.catch((error: unknown) => runtime.observers.report(error, "nonce-reconciliation"))
		.finally(() => {
			scope.dispose();
			if (!runtime.sealed) runtime.admission.resume(pause);
			runtime.tasks.delete(task);
			runtime.progress.resolve();
		});
	runtime.tasks.add(task);
}

async function reconcile(
	runtime: Runtime,
	wallet: WalletIdentity,
	control: OperationControl,
): Promise<void> {
	const revision = runtime.ledger.snapshot(wallet).revision;
	const routing = { chainId: wallet.chainId, wallet: wallet.address };
	const [latest, pending] = await guarded(
		Promise.all([
			runtime.rpc.read({
				method: "eth_getTransactionCount",
				params: [wallet.address, "latest"],
				routing,
				control,
			}),
			runtime.rpc.read({
				method: "eth_getTransactionCount",
				params: [wallet.address, "pending"],
				routing,
				control,
			}),
		]),
		control,
		"tracking",
	);
	if (runtime.sealed || control.signal.aborted) return;
	const plan = await guarded(
		runtime.ledger.reconcile({
			wallet,
			observedRevision: revision,
			observation: {
				wallet,
				latest: latest.value,
				pending: pending.value,
				observedAtMs: runtime.clock.now(),
				endpointId: pending.endpointId,
				endpointLabel: pending.endpointLabel,
			},
		}),
		control,
		"tracking",
	);
	if (!runtime.sealed) dispatch(runtime, plan.actions);
}
