import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import { AdmissionGates } from "../../src/defaults/admission-gates.js";
import type { GateObserver } from "../../src/defaults/admission-load.js";
import type { AdmissionLease, EnterWallet } from "../../src/interfaces/admission-controller.js";
import type { WalletIdentity } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

function lease(operationId: string, wallet: WalletIdentity): AdmissionLease {
	return {
		leaseId: `lease-${operationId}`,
		operationId,
		wallet,
		kind: "execution",
		releaseActive: () => {},
		release: () => {},
	};
}

describe("AdmissionGates quote-refresh yield", () => {
	it("reports the yielding holder released before granting the next holder", async () => {
		const clock = new FakeClock();
		const events: string[] = [];
		const observer: GateObserver = {
			granted: (input: EnterWallet) => events.push(`granted ${input.lease.operationId}`),
			released: (input: EnterWallet, _heldMs: number, completed: boolean) =>
				events.push(`released ${input.lease.operationId} ${completed}`),
		};
		const gates = new AdmissionGates(
			clock,
			() => true,
			() => {},
			observer,
		);
		const wallet = fixtureWallet();
		const owner = lease("owner", wallet);
		const held = await gates.enterWallet({
			lease: owner,
			purpose: "initial",
			control: fixtureControl(),
		});
		const repair = gates.enterWallet({
			lease: lease("repair", wallet),
			purpose: "repair",
			control: fixtureControl(),
		});
		held.yieldForQuoteRefresh();
		await repair;
		expect(events).toEqual(["granted owner", "released owner false", "granted repair"]);
	});
});

describe("AdmissionWallets maintenance selection", () => {
	const wallet = (index: number): WalletIdentity => ({
		chainId: 1,
		address: `0x${index.toString(16).padStart(40, "0")}` as `0x${string}`,
	});

	function target(kind: "execution" | "maintenance") {
		const wallets = [wallet(1), wallet(2)];
		return new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: kind === "execution" ? wallets : [wallet(9)],
			maintenanceWallets: kind === "maintenance" ? wallets : [],
			maxInFlight: 10,
			maxTrackedOperations: 10,
			maxQueuedSubmissions: 10,
			maintenanceSlots: 10,
		});
	}

	/** Leaves wallet 1 busy and the round-robin cursor pointing at it. */
	async function thirdChoice(kind: "execution" | "maintenance"): Promise<string> {
		const controller = target(kind);
		const admit = (operationId: string) =>
			controller.admit({ operationId, kind, control: fixtureControl() });
		await admit("first");
		const second = await admit("second");
		second.release();
		return (await admit("third")).wallet.address;
	}

	it("keeps plain round-robin for maintenance wallets", async () => {
		expect(await thirdChoice("maintenance")).toBe(wallet(1).address);
	});

	it("still picks the least-busy execution wallet", async () => {
		expect(await thirdChoice("execution")).toBe(wallet(2).address);
	});
});
