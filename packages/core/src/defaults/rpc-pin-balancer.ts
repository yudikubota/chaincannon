import type { Clock } from "../interfaces/clock.js";
import { type DecayedCounts, decay, newCounts } from "./rpc-health-cell.js";

/** Load-aware wallet -> endpoint send affinity; docs/design/provider-health.md §3 "Wallet pinning". */

const SEND_COUNT_HALF_LIFE_MS = 10_000;
const KEEP_SCORE_RATIO = 0.5;
const OVERLOAD_SHARE_RATIO = 2;
const OVERLOAD_HOLD_MS = 10_000;
const REBALANCE_MIN_SENDS = 10;
/** At most one rebalance move off one endpoint per spacing, so moves cannot overshoot. */
const REBALANCE_SPACING_MS = 2_000;

export interface PinBalancerOptions {
	readonly clock: Clock;
	/** false keeps pins sticky; only an unusable pinned endpoint forces a move. */
	readonly enabled: boolean;
	readonly repinIntervalMs: number;
	readonly onMove?: (move: PinMove) => void;
}

export interface PinMove {
	readonly wallet: string;
	readonly from: string;
	readonly to: string;
	readonly reason: "unavailable" | "keep-rule" | "rebalance";
}

/** An endpoint that may take this send invocation, with its send-cell weight and score. */
export interface PinCandidate {
	readonly id: string;
	readonly weight: number;
	readonly score: number;
}

export interface PinRequest {
	readonly wallet: string;
	readonly candidates: readonly PinCandidate[];
	/** True when the endpoint's send cell is usable at all, ignoring per-call exclusions. */
	readonly sendable: (endpointId: string) => boolean;
}

interface WalletPin {
	endpointId: string;
	movedAtMs: number;
	lastSendAtMs: number;
}

export class PinBalancer {
	private readonly pins = new Map<string, WalletPin>();
	private readonly sends = new Map<string, DecayedCounts>();
	private readonly overloadedSince = new Map<string, number>();
	private readonly lastRebalanceAt = new Map<string, number>();

	constructor(private readonly options: PinBalancerOptions) {}

	/** Endpoint for this send; moves the pin only at this send boundary. */
	choose(request: PinRequest): string {
		const pin = this.pins.get(request.wallet);
		const now = this.options.clock.now();
		if (!pin) {
			const endpointId = this.leastLoaded(request.candidates);
			this.pins.set(request.wallet, {
				endpointId,
				movedAtMs: now,
				lastSendAtMs: Number.NEGATIVE_INFINITY,
			});
			return endpointId;
		}
		if (!request.sendable(pin.endpointId)) return this.move(request, pin, "unavailable");
		const current = request.candidates.find((item) => item.id === pin.endpointId);
		// Excluded for this invocation only (an engine retry): route elsewhere, keep the pin.
		if (!current) return this.leastLoaded(request.candidates);
		const overloaded = this.overloadedFor(request, pin.endpointId);
		if (!this.options.enabled || now - pin.movedAtMs < this.options.repinIntervalMs)
			return pin.endpointId;
		const best = Math.max(...request.candidates.map((item) => item.score));
		if (current.score < KEEP_SCORE_RATIO * best) return this.move(request, pin, "keep-rule");
		if (overloaded && this.rebalanceDue(pin)) return this.move(request, pin, "rebalance");
		return pin.endpointId;
	}

	recordSend(endpointId: string, wallet?: string): void {
		const now = this.options.clock.now();
		const counts = decay(this.counts(endpointId), now, SEND_COUNT_HALF_LIFE_MS);
		counts.good += 1;
		const pin = wallet ? this.pins.get(wallet) : undefined;
		if (pin) pin.lastSendAtMs = now;
	}

	pinnedEndpoint(wallet: string): string | undefined {
		return this.pins.get(wallet)?.endpointId;
	}

	pinnedWallets(endpointId: string): number {
		let count = 0;
		for (const pin of this.pins.values()) if (pin.endpointId === endpointId) count++;
		return count;
	}

	clear(): void {
		this.pins.clear();
	}

	private move(request: PinRequest, pin: WalletPin, reason: PinMove["reason"]): string {
		const others = request.candidates.filter((item) => item.id !== pin.endpointId);
		if (others.length === 0) return this.leastLoaded(request.candidates);
		const from = pin.endpointId;
		const now = this.options.clock.now();
		pin.endpointId = this.leastLoaded(others);
		pin.movedAtMs = now;
		if (reason === "rebalance") this.lastRebalanceAt.set(from, now);
		this.options.onMove?.({ wallet: request.wallet, from, to: pin.endpointId, reason });
		return pin.endpointId;
	}

	/** Minimises pinned wallets / weight, then recentSendCount / weight, then input order; pins count first so a burst of moves spreads. */
	private leastLoaded(candidates: readonly PinCandidate[]): string {
		const now = this.options.clock.now();
		let best = candidates[0] as PinCandidate;
		let bestKey = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
		for (const candidate of candidates) {
			const weight = Math.max(candidate.weight, Number.EPSILON);
			const load = decay(this.counts(candidate.id), now, SEND_COUNT_HALF_LIFE_MS).good;
			const key = [this.pinnedWallets(candidate.id) / weight, load / weight];
			if (!lexicallyLess(key, bestKey)) continue;
			best = candidate;
			bestKey = key;
		}
		return best.id;
	}

	/** True once the endpoint has carried over 2x its weight-proportional send share for 10 s. */
	private overloadedFor(request: PinRequest, endpointId: string): boolean {
		const now = this.options.clock.now();
		const loads = request.candidates.map(
			(item) => decay(this.counts(item.id), now, SEND_COUNT_HALF_LIFE_MS).good,
		);
		const totalLoad = loads.reduce((sum, load) => sum + load, 0);
		const totalWeight = request.candidates.reduce((sum, item) => sum + item.weight, 0);
		const index = request.candidates.findIndex((item) => item.id === endpointId);
		const fair = (request.candidates[index]?.weight ?? 0) / totalWeight;
		const share = (loads[index] ?? 0) / totalLoad;
		if (totalLoad < REBALANCE_MIN_SENDS || share <= OVERLOAD_SHARE_RATIO * fair) {
			this.overloadedSince.delete(endpointId);
			return false;
		}
		const since = this.overloadedSince.get(endpointId) ?? now;
		this.overloadedSince.set(endpointId, since);
		return now - since >= OVERLOAD_HOLD_MS;
	}

	/** Moves only the endpoint's least-recently-sending wallet, one per spacing. */
	private rebalanceDue(pin: WalletPin): boolean {
		const lastMove = this.lastRebalanceAt.get(pin.endpointId) ?? Number.NEGATIVE_INFINITY;
		if (this.options.clock.now() - lastMove < REBALANCE_SPACING_MS) return false;
		return this.leastRecentlySending(pin);
	}

	private leastRecentlySending(pin: WalletPin): boolean {
		for (const other of this.pins.values()) {
			if (other === pin || other.endpointId !== pin.endpointId) continue;
			if (other.lastSendAtMs < pin.lastSendAtMs) return false;
		}
		return true;
	}

	private counts(endpointId: string): DecayedCounts {
		const existing = this.sends.get(endpointId);
		if (existing) return existing;
		const created = newCounts(this.options.clock.now());
		this.sends.set(endpointId, created);
		return created;
	}
}

function lexicallyLess(left: readonly number[], right: readonly number[]): boolean {
	for (let index = 0; index < left.length; index++) {
		const a = left[index] as number;
		const b = right[index] as number;
		if (a !== b) return a < b;
	}
	return false;
}
