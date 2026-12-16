import { DEFAULT_STARTUP_POLL_INTERVAL_MS } from "../defaults-constants.js";
import { WalletPausedError } from "../error-classes.js";
import { WalletNotInitializedError } from "../error-state.js";
import type { NonceLedger, NonceLedgerOptions } from "../interfaces/nonce-ledger.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import type {
	CommitAttempt,
	IncludeReservation,
	InitializeWallet,
	NonceKey,
	NonceReservation,
	QuarantineReservation,
	ReconcileWallet,
	ReconciliationPlan,
	RecordBroadcastResult,
	ReleaseUnbroadcast,
	ReopenReservation,
	ReserveNonce,
	SettleReservation,
	WalletNonceSnapshot,
} from "../nonce-ledger-types.js";
import { assertControlActive, assertSameWallet, nonceKey } from "./nonce-ledger-guards.js";
import { ownedCopy } from "./nonce-ledger-owned.js";
import { planReconciliation } from "./nonce-ledger-reconcile.js";
import { readSettledCounters, type StartupReadDeps } from "./nonce-ledger-startup.js";
import {
	commitInvocation,
	includeEntry,
	quarantineEntry,
	recordResult,
	releaseEntry,
	reopenEntry,
	settleEntry,
} from "./nonce-ledger-transitions.js";
import {
	emptyWalletSnapshot,
	type ReservationEntry,
	WalletNonceState,
} from "./nonce-ledger-wallet.js";

export interface NonceLedgerMemoryStats {
	readonly wallets: number;
	readonly initializations: number;
	readonly reservations: number;
	readonly reusable: number;
	readonly exposures: number;
}

type EntryMutation = (wallet: WalletNonceState, entry: ReservationEntry) => void;

/**
 * Default in-process nonce ledger: one init promise and one mutation queue per wallet,
 * no RPC under the queue. The admission controller owns the wallet gate. docs/design/reliability.md §2, §0 A1–A3.
 */
export class InMemoryNonceLedger implements NonceLedger {
	private readonly wallets = new Map<NonceKey, WalletNonceState>();
	private readonly initializations = new Map<NonceKey, Promise<WalletNonceSnapshot>>();
	private readonly startup: StartupReadDeps;
	private nextReservationId = 1;

	constructor(private readonly options: NonceLedgerOptions) {
		const interval = options.startupPollIntervalMs;
		const pollIntervalMs = interval > 0 ? interval : DEFAULT_STARTUP_POLL_INTERVAL_MS;
		this.startup = { rpc: options.rpc, clock: options.clock, pollIntervalMs };
	}

	initialize(input: InitializeWallet): Promise<WalletNonceSnapshot> {
		const key = nonceKey(input.wallet);
		const wallet = this.wallets.get(key);
		if (wallet?.initialized) return Promise.resolve(wallet.snapshot());
		const inFlight = this.initializations.get(key);
		if (inFlight) return inFlight;
		const initialization = this.runInitialize(key, input);
		this.initializations.set(key, initialization);
		return initialization;
	}

	async reserve(input: ReserveNonce): Promise<NonceReservation> {
		const wallet = await this.awaitInitialized(input.wallet);
		return wallet.queue.run(() => {
			assertControlActive(input.control, this.options.clock, {
				operationId: input.operationId,
				stage: "preparation",
			});
			const reason = wallet.pauseReason();
			if (reason) throw new WalletPausedError({ wallet: wallet.wallet, reason });
			return wallet.allocate(`reservation-${this.nextReservationId++}`, input.operationId);
		});
	}

	async commit(input: CommitAttempt): Promise<void> {
		await this.mutateEntry(input.reservation, (wallet, entry) =>
			commitInvocation(wallet, entry, input.invocation),
		);
	}

	async recordBroadcastResult(input: RecordBroadcastResult): Promise<void> {
		await this.mutateEntry(input.reservation, (wallet, entry) =>
			recordResult(wallet, entry, input.evidence),
		);
	}

	async releaseUnbroadcast(input: ReleaseUnbroadcast): Promise<void> {
		await this.mutateEntry(input.reservation, releaseEntry);
	}

	async reconcile(input: ReconcileWallet): Promise<ReconciliationPlan> {
		assertSameWallet(input.wallet, input.observation.wallet);
		const wallet = this.requireInitialized(input.wallet);
		return wallet.queue.run(() => {
			const actions = planReconciliation(wallet, input.observation, input.observedRevision);
			return ownedCopy({ snapshot: wallet.snapshot(), actions });
		});
	}

	async markIncluded(input: IncludeReservation): Promise<void> {
		await this.mutateEntry(input.reservation, (wallet, entry) =>
			includeEntry(wallet, entry, input.evidence),
		);
	}

	async reopen(input: ReopenReservation): Promise<void> {
		await this.mutateEntry(input.reservation, (wallet, entry) => reopenEntry(wallet, entry, input));
	}

	/** Idempotent: a reservation already pruned below the finalized watermark is a no-op. */
	async settle(input: SettleReservation): Promise<void> {
		const { reservation } = input;
		const wallet = this.requireInitialized(reservation);
		await wallet.queue.run(() => {
			const pruned = !wallet.hasEntry(reservation.reservationId);
			if (pruned && reservation.nonce < wallet.finalizedThrough()) return;
			settleEntry(wallet, wallet.entryFor(reservation), input.evidence);
		});
	}

	async quarantine(input: QuarantineReservation): Promise<void> {
		await this.mutateEntry(input.reservation, quarantineEntry);
	}

	snapshot(input: WalletIdentity): WalletNonceSnapshot {
		return this.wallets.get(nonceKey(input))?.snapshot() ?? emptyWalletSnapshot(input);
	}

	/** Retained-state counters for leak checks; not part of the `NonceLedger` contract. */
	memoryStats(): NonceLedgerMemoryStats {
		let reservations = 0;
		let reusable = 0;
		let exposures = 0;
		for (const wallet of this.wallets.values()) {
			const stats = wallet.memoryStats();
			reservations += stats.reservations;
			reusable += stats.reusable;
			exposures += stats.exposures;
		}
		return {
			wallets: this.wallets.size,
			initializations: this.initializations.size,
			reservations,
			reusable,
			exposures,
		};
	}

	private async runInitialize(
		key: NonceKey,
		input: InitializeWallet,
	): Promise<WalletNonceSnapshot> {
		try {
			const counters = await readSettledCounters(this.startup, input);
			const wallet = this.wallets.get(key) ?? new WalletNonceState(input.wallet);
			this.wallets.set(key, wallet);
			return await wallet.queue.run(() => {
				wallet.applyStartup(counters);
				return wallet.snapshot();
			});
		} catch (error) {
			this.discardUninitialized(key);
			throw error;
		} finally {
			this.initializations.delete(key);
		}
	}

	private discardUninitialized(key: NonceKey): void {
		if (this.wallets.get(key)?.initialized === false) this.wallets.delete(key);
	}

	private async awaitInitialized(identity: WalletIdentity): Promise<WalletNonceState> {
		const inFlight = this.initializations.get(nonceKey(identity));
		if (inFlight) await inFlight;
		return this.requireInitialized(identity);
	}

	private requireInitialized(identity: WalletIdentity): WalletNonceState {
		const wallet = this.wallets.get(nonceKey(identity));
		if (wallet?.initialized) return wallet;
		throw new WalletNotInitializedError({ chainId: identity.chainId, address: identity.address });
	}

	private mutateEntry(reservation: NonceReservation, mutation: EntryMutation): Promise<void> {
		const wallet = this.requireInitialized(reservation);
		return wallet.queue.run(() => mutation(wallet, wallet.entryFor(reservation)));
	}
}
