import type { EnterWallet } from "../interfaces/admission-controller.js";
import type { Clock } from "../interfaces/clock.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import { walletKey } from "./admission-gates.js";

const HOLD_EWMA_ALPHA = 0.2;
/** Unitless stand-in until any wallet has a measured gate hold; cold-start choice is by backlog. */
const UNMEASURED_HOLD = 1;

/** Gate lifecycle callbacks; `completed` is false when the holder yields for a quote refresh. */
export interface GateObserver {
	granted(input: EnterWallet): void;
	released(input: EnterWallet, heldMs: number, completed: boolean): void;
}

/** Projected wait = backlog x smoothed gate hold; docs/design/provider-health.md §10. */
export class WalletLoad implements GateObserver {
	private readonly owners = new Map<string, string>();
	private readonly backlog = new Map<string, number>();
	private readonly holdMs = new Map<string, number>();
	private readonly heldSince = new Map<string, number>();

	constructor(private readonly clock: Clock) {}

	admitted(leaseId: string, wallet: WalletIdentity): void {
		if (this.owners.has(leaseId)) return;
		const key = walletKey(wallet);
		this.owners.set(leaseId, key);
		this.backlog.set(key, (this.backlog.get(key) ?? 0) + 1);
	}

	/** The lease's initial send finished or the lease ended; idempotent. */
	settled(leaseId: string): void {
		const key = this.owners.get(leaseId);
		if (key === undefined) return;
		this.owners.delete(leaseId);
		this.backlog.set(key, Math.max(0, (this.backlog.get(key) ?? 1) - 1));
	}

	granted(input: EnterWallet): void {
		this.heldSince.set(walletKey(input.lease.wallet), this.clock.now());
	}

	released(input: EnterWallet, heldMs: number, completed: boolean): void {
		const key = walletKey(input.lease.wallet);
		this.heldSince.delete(key);
		if (!completed) return;
		const previous = this.holdMs.get(key);
		const sample = Math.max(0, heldMs);
		this.holdMs.set(
			key,
			previous === undefined ? sample : previous + HOLD_EWMA_ALPHA * (sample - previous),
		);
		if (input.purpose === "initial") this.settled(input.lease.leaseId);
	}

	/** A holder stuck on a hung endpoint counts with its elapsed hold before it reports. */
	projectedWait(wallet: WalletIdentity): number {
		const key = walletKey(wallet);
		const backlog = this.backlog.get(key) ?? 0;
		if (backlog === 0) return 0;
		const since = this.heldSince.get(key);
		const elapsed = since === undefined ? 0 : this.clock.now() - since;
		return backlog * Math.max(this.holdMs.get(key) ?? this.typicalHold(), elapsed);
	}

	/** Least projected wait; ties keep the caller's round-robin order. */
	leastBusy(ordered: readonly WalletIdentity[]): WalletIdentity | undefined {
		let best: WalletIdentity | undefined;
		let bestWait = Number.POSITIVE_INFINITY;
		for (const wallet of ordered) {
			const wait = this.projectedWait(wallet);
			if (wait >= bestWait) continue;
			best = wallet;
			bestWait = wait;
		}
		return best;
	}

	private typicalHold(): number {
		if (this.holdMs.size === 0) return UNMEASURED_HOLD;
		let total = 0;
		for (const value of this.holdMs.values()) total += value;
		return total / this.holdMs.size;
	}
}
