import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import { DeadlineExceededError, OperationCancelledError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const wallet = fixtureWallet();

describe("DefaultAdmissionController wallet gates", () => {
	it("removes cancelled and expired gate requests without releasing the held gate", async () => {
		const clock = new FakeClock();
		const target = new DefaultAdmissionController({
			clock,
			executionWallets: [wallet],
			maintenanceWallets: [],
			maxInFlight: 2,
			maxTrackedOperations: 2,
			maxQueuedSubmissions: 2,
			maintenanceSlots: 1,
		});
		const first = await target.admit({
			operationId: "one",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "two",
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "initial",
			control: fixtureControl(),
		});
		const aborter = new AbortController();
		const cancelled = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl({ signal: aborter.signal }),
		});
		const cancelledResult = expect(cancelled).rejects.toBeInstanceOf(OperationCancelledError);
		aborter.abort();
		await cancelledResult;
		const expired = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl({ deadlineMs: 5 }),
		});
		const expiredResult = expect(expired).rejects.toBeInstanceOf(DeadlineExceededError);
		clock.advance(5);
		await expiredResult;
		expect(target.stats()).toMatchObject({ queued: 0, walletGates: 1 });
		held.release();
		const granted = await target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl(),
		});
		granted.release();
	});

	it("skips paused wallets for general admission and restores them by exact owner", async () => {
		const clock = new FakeClock();
		const other = fixtureWallet({ address: "0x3333333333333333333333333333333333333333" });
		const target = new DefaultAdmissionController({
			clock,
			executionWallets: [wallet, other],
			maintenanceWallets: [],
			maxInFlight: 2,
			maxTrackedOperations: 2,
			maxQueuedSubmissions: 2,
			maintenanceSlots: 1,
		});
		target.pause({ wallet, operationId: "one", leaseId: "lease", reason: "quarantine" });
		const selected = await target.admit({
			operationId: "two",
			kind: "execution",
			control: fixtureControl(),
		});
		expect(selected.wallet).toEqual(other);
		target.pause({ wallet: other, operationId: "other", leaseId: "lease", reason: "funding" });
		const waiting = target.admit({
			operationId: "three",
			kind: "execution",
			control: fixtureControl({ deadlineMs: clock.now() + 1 }),
		});
		const timedOut = expect(waiting).rejects.toMatchObject({
			details: { stage: "admission", pausedReason: "quarantine" },
		});
		clock.advance(1);
		await timedOut;
		target.resume({ wallet, operationId: "one", leaseId: "lease", reason: "quarantine" });
		const restored = await target.admit({
			operationId: "four",
			kind: "execution",
			control: fixtureControl(),
		});
		expect(restored.wallet).toEqual(wallet);
	});

	it("serializes repair for two quarantined leases on one wallet while blocking initial work", async () => {
		const target = new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: [wallet],
			maintenanceWallets: [],
			maxInFlight: 3,
			maxTrackedOperations: 3,
			maxQueuedSubmissions: 1,
			maintenanceSlots: 1,
		});
		const first = await target.admit({
			operationId: "one",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "two",
			kind: "execution",
			control: fixtureControl(),
		});
		const initial = await target.admit({
			operationId: "three",
			kind: "execution",
			control: fixtureControl(),
		});
		first.releaseActive();
		second.releaseActive();
		target.pause({ wallet, operationId: "one", leaseId: "lease", reason: "quarantine" });
		target.pause({ wallet, operationId: "two", leaseId: "lease", reason: "quarantine" });
		const pendingInitial = target.enterWallet({
			lease: initial,
			purpose: "initial",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "repair",
			control: fixtureControl(),
		});
		const queued = target.enterWallet({
			lease: second,
			purpose: "replacement",
			control: fixtureControl(),
		});
		expect(target.stats()).toMatchObject({ walletGates: 1, queued: 2 });
		held.release();
		const granted = await queued;
		expect(granted.operationId).toBe("two");
		granted.release();
		expect(target.stats()).toMatchObject({ walletGates: 0, queued: 1 });
		target.resume({ wallet, operationId: "one", leaseId: "lease", reason: "quarantine" });
		expect(target.stats().queued).toBe(1);
		target.resume({ wallet, operationId: "two", leaseId: "lease", reason: "quarantine" });
		const resumed = await pendingInitial;
		expect(resumed.operationId).toBe("three");
		resumed.release();
	});

	it("holds an already queued send through a pause and grants it on resume", async () => {
		const target = new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: [wallet],
			maintenanceWallets: [],
			maxInFlight: 2,
			maxTrackedOperations: 2,
			maxQueuedSubmissions: 1,
			maintenanceSlots: 1,
		});
		const first = await target.admit({
			operationId: "one",
			kind: "execution",
			control: fixtureControl(),
		});
		const second = await target.admit({
			operationId: "two",
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: first,
			purpose: "initial",
			control: fixtureControl(),
		});
		const waiting = target.enterWallet({
			lease: second,
			purpose: "initial",
			control: fixtureControl(),
		});
		target.pause({ wallet, operationId: "fund", leaseId: "lease", reason: "funding" });
		held.release();
		expect(target.stats()).toMatchObject({ walletGates: 0, queued: 1 });
		target.resume({ wallet, operationId: "fund", leaseId: "lease", reason: "funding" });
		const granted = await waiting;
		expect(granted.operationId).toBe("two");
		granted.release();
	});

	it("expires a gate wait while its wallet remains paused", async () => {
		const clock = new FakeClock();
		const target = new DefaultAdmissionController({
			clock,
			executionWallets: [wallet],
			maintenanceWallets: [],
			maxInFlight: 1,
			maxTrackedOperations: 1,
			maxQueuedSubmissions: 1,
			maintenanceSlots: 1,
		});
		const lease = await target.admit({
			operationId: "one",
			kind: "execution",
			control: fixtureControl(),
		});
		target.pause({ wallet, operationId: "fund", leaseId: "lease", reason: "funding" });
		const waiting = target.enterWallet({
			lease,
			purpose: "initial",
			control: fixtureControl({ deadlineMs: 5 }),
		});
		const rejected = expect(waiting).rejects.toBeInstanceOf(DeadlineExceededError);
		expect(target.stats().queued).toBe(1);
		clock.advance(5);
		await rejected;
		expect(target.stats()).toMatchObject({ walletGates: 0, queued: 0 });
	});

	it("keeps a reused operation ID's pause when an earlier lease resumes", async () => {
		const target = new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: [wallet],
			maintenanceWallets: [],
			maxInFlight: 1,
			maxTrackedOperations: 1,
			maxQueuedSubmissions: 1,
			maintenanceSlots: 1,
		});
		const earlier = { wallet, operationId: "same", leaseId: "lease-1", reason: "funding" } as const;
		target.pause(earlier);
		target.pause({ ...earlier, leaseId: "lease-2" });
		target.resume(earlier);
		let admitted = false;
		const pending = target
			.admit({ operationId: "next", kind: "execution", control: fixtureControl() })
			.then((lease) => {
				admitted = true;
				return lease;
			});
		await Promise.resolve();
		expect(admitted).toBe(false);
		target.resume({ ...earlier, leaseId: "lease-2" });
		const lease = await pending;
		lease.release();
	});
});
