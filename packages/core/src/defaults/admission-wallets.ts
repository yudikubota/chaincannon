import { WalletPausedError, WalletUnavailableError } from "../error-classes.js";
import type {
	AdmissionControllerOptions,
	AdmissionLease,
	AdmitOperation,
} from "../interfaces/admission-controller.js";
import type { WalletIdentity } from "../lifecycle-types.js";
import { type AdmissionGates, walletKey } from "./admission-gates.js";
import type { WalletLoad } from "./admission-load.js";

type Kind = AdmissionLease["kind"];
type PauseReason = WalletPausedError["details"]["reason"];

/** Pauses that clear without operator action (funding, nonce-gap repair, quarantine repair). */
const SELF_HEALING = new Set<PauseReason>(["funding", "nonce-gap", "quarantine"]);

/** `paused`: every eligible wallet is held by a self-healing pause; the admission waits. */
export type WalletSelection =
	| { readonly kind: "wallet"; readonly wallet: WalletIdentity }
	| { readonly kind: "paused"; readonly error: WalletPausedError };

/** Least-busy execution wallet (round-robin on ties), round-robin maintenance wallet; skips paused wallets. docs/GUIDE.md "The send path". */
export class AdmissionWallets {
	private executionCursor = 0;
	private maintenanceCursor = 0;

	constructor(
		private readonly options: AdmissionControllerOptions,
		private readonly gates: AdmissionGates,
		private readonly load: WalletLoad,
	) {}

	/** Throws when waiting cannot help: no wallet configured, unknown pin, or a non-healing pause. */
	select(input: AdmitOperation): WalletSelection {
		const wallets = this.wallets(input.kind);
		if (wallets.length === 0) throw new WalletUnavailableError({ reason: "none-configured" });
		if (input.wallet) return this.pinned(wallets, input.wallet);
		const cursor = input.kind === "execution" ? this.executionCursor : this.maintenanceCursor;
		const ordered = wallets.map((_, offset) => wallets[(cursor + offset) % wallets.length]);
		const unpaused = ordered.filter(
			(wallet): wallet is WalletIdentity => !!wallet && !this.gates.isPaused(wallet),
		);
		// Maintenance keeps plain round-robin; docs/design/provider-health.md §10.
		const open = input.kind === "execution" ? this.load.leastBusy(unpaused) : unpaused[0];
		if (open) return { kind: "wallet", wallet: open };
		const healing = ordered.find((wallet) => wallet && this.selfHealing(wallet));
		if (!healing) throw new WalletUnavailableError({ reason: "all-paused" });
		return { kind: "paused", error: this.pausedError(healing) };
	}

	advance(kind: Kind, wallet: WalletIdentity): void {
		const wallets = this.wallets(kind);
		const next =
			(wallets.findIndex((item) => walletKey(item) === walletKey(wallet)) + 1) % wallets.length;
		if (kind === "execution") this.executionCursor = next;
		else this.maintenanceCursor = next;
	}

	private pinned(wallets: readonly WalletIdentity[], requested: WalletIdentity): WalletSelection {
		const wallet = wallets.find((candidate) => walletKey(candidate) === walletKey(requested));
		if (!wallet)
			throw new WalletUnavailableError({ reason: "selection-exhausted", wallet: requested });
		if (!this.gates.isPaused(wallet)) return { kind: "wallet", wallet };
		const error = this.pausedError(wallet);
		if (!this.selfHealing(wallet)) throw error;
		return { kind: "paused", error };
	}

	private selfHealing(wallet: WalletIdentity): boolean {
		const reasons = this.gates.pauseReasons(wallet);
		return reasons.length > 0 && reasons.every((reason) => SELF_HEALING.has(reason));
	}

	/** Names the first owner that will not clear on its own, else the oldest owner. */
	private pausedError(wallet: WalletIdentity): WalletPausedError {
		const reasons = this.gates.pauseReasons(wallet);
		const reason = reasons.find((item) => !SELF_HEALING.has(item)) ?? reasons[0] ?? "quarantine";
		return new WalletPausedError({ wallet, reason });
	}

	private wallets(kind: Kind): readonly WalletIdentity[] {
		return kind === "execution" ? this.options.executionWallets : this.options.maintenanceWallets;
	}
}
