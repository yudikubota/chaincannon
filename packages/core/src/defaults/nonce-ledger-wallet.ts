import type { Hash } from "viem";
import { OperationNotFoundError, type PausedWallet } from "../error-classes.js";
import type { InternalInclusionEvidence, WalletIdentity } from "../lifecycle-types.js";
import type {
	NonceKey,
	NonceReservation,
	ReservationSnapshot,
	ReservationState,
	WalletNonceSnapshot,
} from "../nonce-ledger-types.js";
import type { ExposureSummary, NonceObservation } from "../rpc-types.js";
import { assertReservationMatches, nonceKey } from "./nonce-ledger-guards.js";
import { ownedCopy } from "./nonce-ledger-owned.js";
import { NonceMutationQueue } from "./nonce-ledger-queue.js";

export interface ReservationEntry {
	readonly reservation: NonceReservation;
	state: ReservationState;
	readonly exposures: Map<Hash, ExposureSummary>;
	/** Ledger revision of the last commit/evidence; older RPC observations cannot speak to it. */
	evidenceRevision: number;
	inclusion?: InternalInclusionEvidence;
	conflicted: boolean;
	/** A fresh read showed this live nonce missing from the mempool; docs/design/reliability.md §2 gap repair. */
	gap: boolean;
	/** Ledger revision when the gap was planned; only later commits can clear it. */
	gapRevision: number;
	lastCommit?: { readonly invocationId: string; readonly revision: number };
}

export interface ChainCounters {
	readonly latest: number;
	readonly pending: number;
}

/** Freshest applied counters and the ledger revision they were read at. */
export interface PlanningCounters extends ChainCounters {
	readonly revision: number;
}

export interface WalletMemoryStats {
	readonly reservations: number;
	readonly reusable: number;
	readonly exposures: number;
}

/** Nonce state for one chain/wallet; mutate only inside `queue.run`. docs/design/reliability.md §2. */
export class WalletNonceState {
	readonly key: NonceKey;
	readonly wallet: WalletIdentity;
	readonly queue = new NonceMutationQueue();
	revision = 0;
	initialized = false;
	// Provisional RPC counts: replaced by fresher reads, so a reorg can lower them.
	private observedLatest = 0;
	private pending = 0;
	private countersRevision = -1;
	// Nonces below this are final (moved only by settle); released nonces below it are pruned.
	private finalized = 0;
	private frontier = 0;
	private reusable: number[] = [];
	private readonly entries = new Map<string, ReservationEntry>();

	constructor(wallet: WalletIdentity) {
		this.wallet = ownedCopy({ chainId: wallet.chainId, address: wallet.address });
		this.key = nonceKey(wallet);
	}

	bump(): number {
		this.revision += 1;
		return this.revision;
	}

	finalizedThrough(): number {
		return this.finalized;
	}

	applyStartup(counters: ChainCounters): void {
		this.setCounters(counters, this.revision);
		this.initialized = true;
		this.bump();
	}

	/** Older reads are ignored; same-revision reads merge by maximum. */
	applyObservation(observation: NonceObservation, observedRevision: number): void {
		if (observedRevision < this.countersRevision) return;
		const merged =
			observedRevision > this.countersRevision
				? observation
				: {
						latest: Math.max(this.observedLatest, observation.latest),
						pending: Math.max(this.pending, observation.pending),
					};
		this.setCounters(merged, observedRevision);
		this.bump();
	}

	planningCounters(): PlanningCounters {
		return { latest: this.latest(), pending: this.pending, revision: this.countersRevision };
	}

	/** A canonical final receipt permanently consumes `nonce`. */
	markFinalized(nonce: number): void {
		this.finalized = Math.max(this.finalized, nonce + 1);
		this.reusable = this.reusable.filter((released) => released >= this.finalized);
		this.frontier = Math.max(this.frontier, this.finalized);
	}

	/** Smallest released nonce not provisionally consumed, else the frontier. */
	allocate(reservationId: string, operationId: string): NonceReservation {
		const index = this.reusable.findIndex((released) => released >= this.latest());
		const nonce = index >= 0 ? this.reusable.splice(index, 1)[0] : this.frontier++;
		const reservation = ownedCopy({ ...this.wallet, reservationId, operationId, nonce });
		this.entries.set(reservationId, {
			reservation,
			state: "reserved",
			exposures: new Map(),
			evidenceRevision: this.bump(),
			conflicted: false,
			gap: false,
			gapRevision: 0,
		});
		return reservation;
	}

	entryFor(reservation: NonceReservation): ReservationEntry {
		const entry = this.entries.get(reservation.reservationId);
		if (!entry) throw new OperationNotFoundError({ operationId: reservation.operationId });
		assertReservationMatches(entry.reservation, reservation);
		return entry;
	}

	hasEntry(reservationId: string): boolean {
		return this.entries.has(reservationId);
	}

	/** Drop detailed history; a released nonce stays reusable unless finalized past. */
	remove(entry: ReservationEntry, reusable: boolean): void {
		const { reservationId, nonce } = entry.reservation;
		this.entries.delete(reservationId);
		this.bump();
		if (!reusable || nonce < this.finalized) return;
		this.reusable.push(nonce);
		this.reusable.sort((a, b) => a - b);
	}

	sortedEntries(): ReservationEntry[] {
		return [...this.entries.values()].sort((a, b) => a.reservation.nonce - b.reservation.nonce);
	}

	/** Pauses are owned by reservations; quarantine outranks conflict, which outranks gap. */
	pauseReason(): PausedWallet["reason"] | undefined {
		let conflicted = false;
		let gap = false;
		for (const entry of this.entries.values()) {
			if (entry.state === "quarantined") return "quarantine";
			conflicted = conflicted || entry.conflicted;
			gap = gap || entry.gap;
		}
		if (conflicted) return "nonce-conflict";
		return gap ? "nonce-gap" : undefined;
	}

	snapshot(): WalletNonceSnapshot {
		return ownedCopy({
			wallet: this.wallet,
			key: this.key,
			revision: this.revision,
			initialized: this.initialized,
			latest: this.latest(),
			pending: this.pending,
			nextNonce: this.frontier,
			reusableNonces: [...this.reusable],
			reservations: this.sortedEntries().map(toReservationSnapshot),
			paused: this.pauseReason() !== undefined,
		});
	}

	memoryStats(): WalletMemoryStats {
		let exposures = 0;
		for (const entry of this.entries.values()) exposures += entry.exposures.size;
		return {
			reservations: this.entries.size,
			reusable: this.reusable.length,
			exposures,
		};
	}

	private latest(): number {
		return Math.max(this.observedLatest, this.finalized);
	}

	private setCounters(counters: ChainCounters, revision: number): void {
		this.observedLatest = counters.latest;
		this.pending = counters.pending;
		this.countersRevision = revision;
		this.frontier = Math.max(this.frontier, this.latest());
	}
}

function toReservationSnapshot(entry: ReservationEntry): ReservationSnapshot {
	return {
		reservation: entry.reservation,
		state: entry.state,
		exposures: [...entry.exposures.values()],
	};
}

export function emptyWalletSnapshot(wallet: WalletIdentity): WalletNonceSnapshot {
	return new WalletNonceState(wallet).snapshot();
}
