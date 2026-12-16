import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../error-classes.js";
import type {
	AdmissionLease,
	EnterWallet,
	WalletGate,
	WalletPause,
	WalletQuoteRefreshTicket,
} from "../interfaces/admission-controller.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import type { GateObserver } from "./admission-load.js";
import { armAdmissionWait, assertAdmissionControl } from "./admission-wait.js";

interface PendingGate {
	input: EnterWallet;
	readonly resolve: (gate: WalletGate) => void;
	readonly reject: (error: OperationCancelledError | DeadlineExceededError) => void;
	cleanup: () => void;
	done: boolean;
	ready: boolean;
}

interface GateOwner {
	readonly leaseId: string;
	readonly token: number;
}

export function walletKey(wallet: WalletIdentity): string {
	return `${wallet.chainId}:${wallet.address.toLowerCase()}`;
}

function ownerKey(input: WalletPause): string {
	return `${input.operationId}:${input.leaseId}:${input.reason}`;
}

/** Per-wallet reserve/sign/broadcast serialization, independent of admission slots. */
export class AdmissionGates {
	private readonly owners = new Map<string, GateOwner>();
	private readonly pauses = new Map<string, Map<string, WalletPause>>();
	private readonly queue: PendingGate[] = [];
	private nextToken = 1;

	constructor(
		private readonly clock: Clock,
		private readonly validLease: (
			lease: AdmissionLease,
			purpose: EnterWallet["purpose"],
		) => boolean,
		private readonly onPauseChanged: () => void,
		private readonly observer?: GateObserver,
	) {}

	async enterWallet(input: EnterWallet): Promise<WalletGate> {
		this.assertLease(input);
		assertAdmissionControl(this.clock, input.control, input.lease.operationId);
		const key = walletKey(input.lease.wallet);
		if (
			this.allowed(input) &&
			!this.owners.has(key) &&
			!this.queue.some((entry) => walletKey(entry.input.lease.wallet) === key)
		)
			return Promise.resolve(this.grant(input));
		return new Promise<WalletGate>((resolve, reject) => {
			const entry: PendingGate = {
				input,
				resolve,
				reject,
				cleanup: () => {},
				done: false,
				ready: true,
			};
			this.queue.push(entry);
			entry.cleanup = this.arm(entry);
			if (entry.done) entry.cleanup();
			this.pump();
		});
	}

	pause(input: WalletPause): void {
		const key = walletKey(input.wallet);
		const owners = this.pauses.get(key) ?? new Map<string, WalletPause>();
		owners.set(ownerKey(input), { ...input, wallet: { ...input.wallet } });
		this.pauses.set(key, owners);
		this.onPauseChanged();
		this.pump();
	}

	resume(input: WalletPause): void {
		const key = walletKey(input.wallet);
		const owners = this.pauses.get(key);
		owners?.delete(ownerKey(input));
		if (owners?.size === 0) this.pauses.delete(key);
		this.onPauseChanged();
		this.pump();
	}

	isPaused(wallet: WalletIdentity): boolean {
		return this.pauses.has(walletKey(wallet));
	}

	/** Active pause reasons, oldest owner first; empty when the wallet is not paused. */
	pauseReasons(wallet: WalletIdentity): WalletPause["reason"][] {
		return [...(this.pauses.get(walletKey(wallet))?.values() ?? [])].map((owner) => owner.reason);
	}

	queued(): number {
		return this.queue.length;
	}

	held(): number {
		return this.owners.size;
	}

	releaseLease(lease: AdmissionLease): void {
		const key = walletKey(lease.wallet);
		if (this.owners.get(key)?.leaseId === lease.leaseId) this.owners.delete(key);
		for (const entry of [...this.queue]) {
			if (entry.input.lease === lease)
				this.reject(
					entry,
					new OperationCancelledError({
						operationId: lease.operationId,
						stage: "admission",
						reason: "caller",
					}),
				);
		}
		this.pump();
	}

	pump(): void {
		const blockedInitial = new Set<string>();
		for (const entry of [...this.queue]) {
			if (!this.validLease(entry.input.lease, entry.input.purpose)) {
				this.reject(
					entry,
					new OperationCancelledError({
						operationId: entry.input.lease.operationId,
						stage: "admission",
						reason: "caller",
					}),
				);
				continue;
			}
			if (!this.readyForPump(entry, blockedInitial)) continue;
			entry.done = true;
			this.queue.splice(this.queue.indexOf(entry), 1);
			entry.cleanup();
			entry.resolve(this.grant(entry.input));
		}
	}

	private readyForPump(entry: PendingGate, blockedInitial: Set<string>): boolean {
		const key = walletKey(entry.input.lease.wallet);
		if (entry.input.purpose === "initial") {
			if (blockedInitial.has(key)) return false;
			blockedInitial.add(key);
		}
		return entry.ready && this.allowed(entry.input) && !this.owners.has(key);
	}

	private assertLease(input: EnterWallet): void {
		if (!this.validLease(input.lease, input.purpose))
			throw new InvalidTransactionError({ field: "lease", reason: "invalid" });
	}

	private allowed(input: EnterWallet): boolean {
		const owners = this.pauses.get(walletKey(input.lease.wallet));
		if (!owners) return true;
		// A retained lease may repair already exposed bytes even when another
		// operation on the same wallet also owns a quarantine or funding pause.
		return input.purpose !== "initial";
	}

	private grant(input: EnterWallet): WalletGate {
		const { lease } = input;
		const key = walletKey(lease.wallet);
		const token = this.nextToken++;
		this.owners.set(key, { leaseId: lease.leaseId, token });
		const grantedAtMs = this.clock.now();
		this.observer?.granted(input);
		let released = false;
		return {
			wallet: lease.wallet,
			operationId: lease.operationId,
			yieldForQuoteRefresh: () =>
				this.yieldForQuoteRefresh(input, token, () =>
					this.observer?.released(input, this.clock.now() - grantedAtMs, false),
				),
			release: () => {
				if (released) return;
				released = true;
				if (this.owners.get(key)?.token === token) this.owners.delete(key);
				this.observer?.released(input, this.clock.now() - grantedAtMs, true);
				this.pump();
			},
		};
	}

	/** `onReleased` runs before the pump so a gate re-granted on the same wallet keeps its observer state. */
	private yieldForQuoteRefresh(
		input: EnterWallet,
		token: number,
		onReleased: () => void,
	): WalletQuoteRefreshTicket {
		const key = walletKey(input.lease.wallet);
		if (this.owners.get(key)?.token !== token)
			throw new InvalidTransactionError({ field: "gate", reason: "invalid" });
		this.owners.delete(key);
		onReleased();
		let resolvePromise: (gate: WalletGate) => void = () => {};
		let rejectPromise: (error: OperationCancelledError | DeadlineExceededError) => void = () => {};
		const promise = new Promise<WalletGate>((resolve, reject) => {
			resolvePromise = resolve;
			rejectPromise = reject;
		});
		void promise.catch(() => {});
		const entry: PendingGate = {
			input,
			resolve: resolvePromise,
			reject: rejectPromise,
			cleanup: () => {},
			done: false,
			ready: false,
		};
		this.queue.unshift(entry);
		this.rearm(entry);
		let requested = false;
		return {
			reacquire: (control: OperationControl) => {
				if (requested || entry.done) return promise;
				requested = true;
				entry.cleanup();
				entry.input = { ...input, control };
				entry.ready = true;
				this.rearm(entry);
				return promise;
			},
			cancel: () =>
				this.reject(
					entry,
					new OperationCancelledError({
						operationId: input.lease.operationId,
						stage: "admission",
						reason: "caller",
					}),
				),
		};
	}

	private rearm(entry: PendingGate): void {
		entry.cleanup = this.arm(entry);
		if (entry.done) entry.cleanup();
		this.pump();
	}

	private arm(entry: PendingGate): () => void {
		const { input } = entry;
		return armAdmissionWait(
			this.clock,
			input.control,
			() =>
				this.reject(
					entry,
					new OperationCancelledError({
						operationId: input.lease.operationId,
						stage: "admission",
						reason: "caller",
					}),
				),
			() =>
				this.reject(
					entry,
					new DeadlineExceededError({
						operationId: input.lease.operationId,
						stage: "admission",
						deadlineMs: input.control.deadlineMs,
					}),
				),
		);
	}

	private reject(entry: PendingGate, error: OperationCancelledError | DeadlineExceededError): void {
		if (entry.done) return;
		entry.done = true;
		this.queue.splice(this.queue.indexOf(entry), 1);
		entry.cleanup();
		entry.reject(error);
		queueMicrotask(() => this.pump());
	}
}
