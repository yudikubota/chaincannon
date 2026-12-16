import type {
	DeadlineExceededError,
	LifecycleStateError,
	OperationCancelledError,
	WalletPausedError,
	WalletUnavailableError,
} from "../error-classes.js";
import { QueueCapacityError } from "../error-classes.js";
import type { AdmissionLease, AdmitOperation } from "../interfaces/admission-controller.js";

export type PendingFailure =
	| DeadlineExceededError
	| OperationCancelledError
	| LifecycleStateError
	| WalletPausedError
	| WalletUnavailableError;

/** `capacity`: an open wallet but no free slot. `pause`: every eligible wallet is paused. */
export type WaitReason = "capacity" | "pause";

export interface PendingAdmission {
	readonly input: AdmitOperation;
	readonly resolve: (lease: AdmissionLease) => void;
	readonly reject: (error: PendingFailure) => void;
	cleanup: () => void;
	done: boolean;
	waitingOn: WaitReason;
}

/** Two FIFO queues, each holding at most maxQueuedSubmissions, so pause waiters never block open wallets. */
export class AdmissionQueues {
	private readonly queues: Record<WaitReason, PendingAdmission[]> = { capacity: [], pause: [] };

	constructor(private readonly limit: number) {}

	length(reason: WaitReason): number {
		return this.queues[reason].length;
	}

	size(): number {
		return this.queues.capacity.length + this.queues.pause.length;
	}

	assertRoom(reason: WaitReason): void {
		const inUse = this.queues[reason].length;
		if (inUse >= this.limit) throw new QueueCapacityError({ limit: this.limit, inUse });
	}

	add(entry: PendingAdmission): void {
		this.queues[entry.waitingOn].push(entry);
	}

	remove(entry: PendingAdmission): void {
		const queue = this.queues[entry.waitingOn];
		const index = queue.indexOf(entry);
		if (index >= 0) queue.splice(index, 1);
	}

	/** Requeues at the back of the other queue only if it has room; otherwise the entry keeps its place. */
	move(entry: PendingAdmission, reason: WaitReason): void {
		if (entry.waitingOn === reason || this.queues[reason].length >= this.limit) return;
		this.remove(entry);
		entry.waitingOn = reason;
		this.add(entry);
	}

	/** Snapshot in service order: capacity waiters first, then pause waiters. */
	entries(): PendingAdmission[] {
		return [...this.queues.capacity, ...this.queues.pause];
	}
}
