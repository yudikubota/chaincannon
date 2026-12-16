import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import { DeadlineExceededError, OperationCancelledError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

function setup() {
	const clock = new FakeClock();
	const wallet = fixtureWallet();
	const target = new DefaultAdmissionController({
		clock,
		executionWallets: [wallet],
		maintenanceWallets: [],
		maxInFlight: 3,
		maxTrackedOperations: 3,
		maxQueuedSubmissions: 3,
		maintenanceSlots: 1,
	});
	return { clock, wallet, target };
}

describe("wallet quote refresh tickets", () => {
	it("keeps the old turn while allowing repair to pass", async () => {
		const { target } = setup();
		const first = await target.admit({
			operationId: "first",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "second",
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "initial",
			control: fixtureControl(),
		});
		const later = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl(),
		});
		let laterGranted = false;
		void later.then(() => {
			laterGranted = true;
		});
		const ticket = held.yieldForQuoteRefresh();
		const repair = await target.enterWallet({
			lease: first,
			purpose: "repair",
			control: fixtureControl(),
		});
		const refreshed = ticket.reacquire(fixtureControl());
		expect(ticket.reacquire(fixtureControl())).toBe(refreshed);
		await Promise.resolve();
		expect(laterGranted).toBe(false);
		repair.release();
		const next = await refreshed;
		expect(next.operationId).toBe("first");
		expect(() => held.yieldForQuoteRefresh()).toThrow();
		held.release();
		expect(target.stats().walletGates).toBe(1);
		next.release();
		expect((await later).operationId).toBe("second");
	});

	it("cancellation removes the placeholder and wakes the next wallet turn", async () => {
		const { target } = setup();
		const first = await target.admit({
			operationId: "first",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "second",
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "initial",
			control: fixtureControl(),
		});
		const later = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl(),
		});
		const ticket = held.yieldForQuoteRefresh();
		const repair = await target.enterWallet({
			lease: first,
			purpose: "repair",
			control: fixtureControl(),
		});
		const rejected = expect(ticket.reacquire(fixtureControl())).rejects.toBeInstanceOf(
			OperationCancelledError,
		);
		ticket.cancel();
		ticket.cancel();
		await rejected;
		repair.release();
		const next = await later;
		expect(next.operationId).toBe("second");
		next.release();
	});

	it("immediately expired reacquire removes its wait and placeholder", async () => {
		const { target } = setup();
		const first = await target.admit({
			operationId: "first",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "second",
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "initial",
			control: fixtureControl(),
		});
		const later = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl(),
		});
		const ticket = held.yieldForQuoteRefresh();
		await expect(ticket.reacquire(fixtureControl({ deadlineMs: 0 }))).rejects.toBeInstanceOf(
			DeadlineExceededError,
		);
		const next = await later;
		expect(target.stats()).toMatchObject({ queued: 0, walletGates: 1 });
		next.release();
	});
});
