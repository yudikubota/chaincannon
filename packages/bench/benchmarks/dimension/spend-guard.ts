export interface SpendSnapshot {
	readonly capWei?: bigint;
	readonly measuredWei: bigint;
	readonly tripped: boolean;
}

/**
 * Tracks measured spend (receipt gas cost plus a per-mint L1 allowance) and calls `onTrip`
 * once when it crosses the cap. In-flight operations may still land after the trip.
 */
export class SpendGuard {
	private measuredWei: bigint;
	private tripped = false;

	constructor(
		private readonly capWei: bigint | undefined,
		private readonly l1AllowancePerMintWei: bigint,
		private readonly onTrip: () => void,
		baselineWei = 0n,
	) {
		this.measuredWei = baselineWei;
	}

	recordGasCost(gasCostWei: bigint, isMint: boolean): void {
		this.measuredWei += gasCostWei + (isMint ? this.l1AllowancePerMintWei : 0n);
		if (this.tripped || this.capWei === undefined || this.measuredWei < this.capWei) return;
		this.tripped = true;
		this.onTrip();
	}

	snapshot(): SpendSnapshot {
		return { capWei: this.capWei, measuredWei: this.measuredWei, tripped: this.tripped };
	}
}
