import {
	DeadlineExceededError,
	LifecycleStateError,
	OperationCancelledError,
	TrackedCapacityError,
	WalletPausedError,
	WalletUnavailableError,
} from "../error-classes.js";
import type {
	AdmissionController,
	AdmissionControllerOptions,
	AdmissionLease,
	AdmissionStats,
	AdmitOperation,
	WalletPause,
} from "../interfaces/admission-controller.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import { AdmissionGates } from "./admission-gates.js";
import { WalletLoad } from "./admission-load.js";
import { AdmissionQueues, type PendingAdmission, type PendingFailure } from "./admission-queue.js";
import { armAdmissionWait, assertAdmissionControl } from "./admission-wait.js";
import { AdmissionWallets, type WalletSelection } from "./admission-wallets.js";

type Kind = AdmissionLease["kind"];

interface LeaseState {
	readonly external: AdmissionLease;
	activeHeld: boolean;
	trackedHeld: boolean;
}
/** Atomic active/tracked leases plus a separate short per-wallet broadcast gate. */
export class DefaultAdmissionController implements AdmissionController {
	private readonly options: AdmissionControllerOptions;
	private readonly leases = new Map<string, LeaseState>();
	private readonly gates: AdmissionGates;
	private readonly selector: AdmissionWallets;
	private readonly load: WalletLoad;
	private readonly queues: AdmissionQueues;
	private activeExecution = 0;
	private trackedExecution = 0;
	private activeMaintenance = 0;
	private trackedMaintenance = 0;
	private nextLeaseId = 1;
	private closing = false;

	constructor(options: AdmissionControllerOptions) {
		this.options = {
			...options,
			executionWallets: options.executionWallets.map((wallet) => Object.freeze({ ...wallet })),
			maintenanceWallets: options.maintenanceWallets.map((wallet) => Object.freeze({ ...wallet })),
		};
		this.load = new WalletLoad(this.options.clock);
		this.gates = new AdmissionGates(
			this.options.clock,
			(lease, purpose) => this.validLease(lease, purpose),
			() => this.pumpAdmissions(),
			this.load,
		);
		this.selector = new AdmissionWallets(this.options, this.gates, this.load);
		this.queues = new AdmissionQueues(this.options.maxQueuedSubmissions);
	}

	async admit(input: AdmitOperation): Promise<AdmissionLease> {
		if (this.closing) throw new LifecycleStateError({ state: "closing", action: "send" });
		assertAdmissionControl(this.options.clock, input.control, input.operationId);
		const selection = this.selector.select(input);
		if (!this.trackedAvailable(input.kind))
			throw new TrackedCapacityError({
				limit: this.trackedLimit(input.kind),
				inUse: this.trackedCount(input.kind),
			});
		const waitingOn = selection.kind === "paused" ? "pause" : "capacity";
		// Pause waiters sit in their own queue and never delay a grant to an open wallet.
		if (
			selection.kind === "wallet" &&
			this.activeAvailable(input.kind) &&
			this.queues.length("capacity") === 0
		)
			return Promise.resolve(this.grant(input, selection.wallet));
		this.queues.assertRoom(waitingOn);
		return new Promise<AdmissionLease>((resolve, reject) => {
			const entry: PendingAdmission = {
				input,
				resolve,
				reject,
				cleanup: () => {},
				done: false,
				waitingOn,
			};
			this.queues.add(entry);
			entry.cleanup = armAdmissionWait(
				this.options.clock,
				input.control,
				() =>
					this.rejectAdmission(
						entry,
						new OperationCancelledError({
							operationId: input.operationId,
							stage: "admission",
							reason: "caller",
						}),
					),
				() => this.rejectAdmission(entry, this.deadlineFailure(entry)),
			);
			if (entry.done) entry.cleanup();
			this.pumpAdmissions();
		});
	}

	enterWallet(
		input: Parameters<AdmissionController["enterWallet"]>[0],
	): ReturnType<AdmissionController["enterWallet"]> {
		return this.gates.enterWallet(input);
	}

	pause(input: WalletPause): void {
		this.gates.pause(input);
	}

	resume(input: WalletPause): void {
		this.gates.resume(input);
	}

	beginClose(): void {
		if (this.closing) return;
		this.closing = true;
		for (const entry of this.queues.entries())
			this.rejectAdmission(entry, new LifecycleStateError({ state: "closing", action: "send" }));
		// Existing leases retain gate access so drain can finish.
		this.gates.pump();
	}

	stats(): AdmissionStats {
		return {
			active: this.activeExecution + this.activeMaintenance,
			tracked: this.trackedExecution + this.trackedMaintenance,
			queued: this.queues.size() + this.gates.queued(),
			maintenance: this.trackedMaintenance,
			walletGates: this.gates.held(),
		};
	}

	private activeAvailable(kind: Kind): boolean {
		return (
			this.activeCount(kind) <
			(kind === "execution" ? this.options.maxInFlight : this.options.maintenanceSlots)
		);
	}
	private trackedAvailable(kind: Kind): boolean {
		return this.trackedCount(kind) < this.trackedLimit(kind);
	}
	private activeCount(kind: Kind): number {
		return kind === "execution" ? this.activeExecution : this.activeMaintenance;
	}
	private trackedCount(kind: Kind): number {
		return kind === "execution" ? this.trackedExecution : this.trackedMaintenance;
	}
	private trackedLimit(kind: Kind): number {
		return kind === "execution" ? this.options.maxTrackedOperations : this.options.maintenanceSlots;
	}

	private grant(input: AdmitOperation, wallet: WalletIdentity): AdmissionLease {
		const leaseId = `lease-${this.nextLeaseId++}`;
		const external: AdmissionLease = {
			leaseId,
			operationId: input.operationId,
			wallet,
			kind: input.kind,
			releaseActive: () => this.releaseActive(leaseId),
			release: () => this.release(leaseId),
		};
		this.leases.set(leaseId, { external, activeHeld: true, trackedHeld: true });
		if (input.kind === "execution") {
			this.activeExecution++;
			this.trackedExecution++;
		} else {
			this.activeMaintenance++;
			this.trackedMaintenance++;
		}
		this.selector.advance(input.kind, wallet);
		this.load.admitted(leaseId, wallet);
		return external;
	}

	private releaseActive(id: string): void {
		const state = this.leases.get(id);
		if (!state?.activeHeld) return;
		state.activeHeld = false;
		this.load.settled(id);
		if (state.external.kind === "execution") this.activeExecution--;
		else this.activeMaintenance--;
		this.pumpAdmissions();
	}

	private release(id: string): void {
		const state = this.leases.get(id);
		if (!state?.trackedHeld) return;
		this.releaseActive(id);
		state.trackedHeld = false;
		if (state.external.kind === "execution") this.trackedExecution--;
		else this.trackedMaintenance--;
		this.leases.delete(id);
		this.gates.releaseLease(state.external);
		this.pumpAdmissions();
		this.gates.pump();
	}

	private validLease(
		lease: AdmissionLease,
		purpose: Parameters<AdmissionController["enterWallet"]>[0]["purpose"],
	): boolean {
		const state = this.leases.get(lease.leaseId);
		return (
			state?.trackedHeld === true &&
			state.external === lease &&
			(purpose !== "initial" || state.activeHeld)
		);
	}

	private rejectAdmission(entry: PendingAdmission, error: PendingFailure): void {
		if (entry.done) return;
		entry.done = true;
		this.queues.remove(entry);
		entry.cleanup();
		entry.reject(error);
	}

	private pumpAdmissions(): void {
		if (this.closing) return;
		for (const entry of this.queues.entries()) {
			const wallet = this.queuedWallet(entry);
			if (!wallet) continue;
			if (!this.activeAvailable(entry.input.kind) || !this.trackedAvailable(entry.input.kind)) {
				this.queues.move(entry, "capacity");
				continue;
			}
			entry.done = true;
			this.queues.remove(entry);
			entry.cleanup();
			entry.resolve(this.grant(entry.input, wallet));
		}
	}

	/** Waiting only continues while a self-healing pause blocks every eligible wallet. */
	private queuedWallet(entry: PendingAdmission): WalletIdentity | undefined {
		const selection = this.trySelect(entry.input);
		if (selection instanceof Error) {
			this.rejectAdmission(entry, selection);
			return undefined;
		}
		if (selection.kind === "wallet") return selection.wallet;
		this.queues.move(entry, "pause");
		return undefined;
	}

	/** Always a deadline failure; `pausedReason` names the pause a waiter was blocked by. */
	private deadlineFailure(entry: PendingAdmission): DeadlineExceededError {
		const selection = entry.waitingOn === "pause" ? this.trySelect(entry.input) : undefined;
		const pausedReason =
			selection && !(selection instanceof Error) && selection.kind === "paused"
				? selection.error.details.reason
				: undefined;
		return new DeadlineExceededError({
			operationId: entry.input.operationId,
			stage: "admission",
			deadlineMs: entry.input.control.deadlineMs,
			...(pausedReason ? { pausedReason } : {}),
		});
	}

	private trySelect(
		input: AdmitOperation,
	): WalletSelection | WalletPausedError | WalletUnavailableError {
		try {
			return this.selector.select(input);
		} catch (error) {
			if (error instanceof WalletPausedError || error instanceof WalletUnavailableError)
				return error;
			throw error;
		}
	}
}
