import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	LifecycleStateError,
	OperationCancelledError,
	QueueCapacityError,
	TrackedCapacityError,
} from "../../src/error-classes.js";
import type { AdmissionControllerOptions } from "../../src/interfaces/admission-controller.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const first = fixtureWallet();
const second = fixtureWallet({ address: "0x3333333333333333333333333333333333333333" });
const treasury = fixtureWallet({ address: "0x4444444444444444444444444444444444444444" });

function controller(
	clock: FakeClock,
	overrides: Partial<AdmissionControllerOptions> = {},
): DefaultAdmissionController {
	return new DefaultAdmissionController({
		clock,
		executionWallets: [first, second],
		maintenanceWallets: [treasury],
		maxInFlight: 1,
		maxTrackedOperations: 2,
		maxQueuedSubmissions: 1,
		maintenanceSlots: 1,
		...overrides,
	});
}

describe("DefaultAdmissionController", () => {
	it("queues active capacity FIFO, bounds the queue, and releases leases once", async () => {
		const target = controller(new FakeClock());
		const lease1 = await target.admit({
			operationId: "op-1",
			kind: "execution",
			control: fixtureControl(),
		});
		const pending = target.admit({
			operationId: "op-2",
			kind: "execution",
			control: fixtureControl(),
		});
		expect(target.stats()).toMatchObject({ active: 1, tracked: 1, queued: 1 });
		await expect(
			target.admit({ operationId: "op-3", kind: "execution", control: fixtureControl() }),
		).rejects.toBeInstanceOf(QueueCapacityError);
		lease1.releaseActive();
		const lease2 = await pending;
		expect(lease2.operationId).toBe("op-2");
		expect(target.stats()).toMatchObject({ active: 1, tracked: 2, queued: 0 });
		lease1.releaseActive();
		await expect(
			target.admit({ operationId: "op-4", kind: "execution", control: fixtureControl() }),
		).rejects.toBeInstanceOf(TrackedCapacityError);
		lease1.release();
		lease1.release();
		lease2.release();
		expect(target.stats()).toMatchObject({ active: 0, tracked: 0 });
	});

	it("keeps maintenance active and tracked capacity separate", async () => {
		const target = controller(new FakeClock(), { maxTrackedOperations: 1 });
		const execution = await target.admit({
			operationId: "exec",
			kind: "execution",
			control: fixtureControl(),
		});
		const maintenance = await target.admit({
			operationId: "fund",
			kind: "maintenance",
			control: fixtureControl(),
		});
		expect(target.stats()).toMatchObject({ active: 2, tracked: 2, maintenance: 1 });
		maintenance.releaseActive();
		await expect(
			target.admit({ operationId: "fund-2", kind: "maintenance", control: fixtureControl() }),
		).rejects.toBeInstanceOf(TrackedCapacityError);
		maintenance.release();
		expect(target.stats().maintenance).toBe(0);
		expect(execution.kind).toBe("execution");
	});

	it("serializes each wallet gate while allowing another wallet to progress", async () => {
		const target = controller(new FakeClock(), { maxInFlight: 3, maxTrackedOperations: 3 });
		const lease1 = await target.admit({
			operationId: "op-1",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		const lease2 = await target.admit({
			operationId: "op-2",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		const lease3 = await target.admit({
			operationId: "op-3",
			wallet: second,
			kind: "execution",
			control: fixtureControl(),
		});
		const gate1 = await target.enterWallet({
			lease: lease1,
			purpose: "initial",
			control: fixtureControl(),
		});
		const queued = target.enterWallet({
			lease: lease2,
			purpose: "initial",
			control: fixtureControl(),
		});
		const gate3 = await target.enterWallet({
			lease: lease3,
			purpose: "initial",
			control: fixtureControl(),
		});
		expect(target.stats()).toMatchObject({ walletGates: 2, queued: 1 });
		gate1.release();
		const gate2 = await queued;
		expect(gate2.operationId).toBe("op-2");
		gate1.release();
		expect(target.stats().walletGates).toBe(2);
		gate2.release();
		gate3.release();
	});

	it("owns pauses by operation and lets its quarantined repair use the gate during drain", async () => {
		const target = controller(new FakeClock(), { maxInFlight: 2 });
		const lease = await target.admit({
			operationId: "op-1",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		lease.releaseActive();
		await expect(
			target.enterWallet({ lease, purpose: "initial", control: fixtureControl() }),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		target.pause({ wallet: first, operationId: "op-1", leaseId: "lease", reason: "quarantine" });
		const blocked = target.admit({
			operationId: "blocked",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		const closing = expect(blocked).rejects.toBeInstanceOf(LifecycleStateError);
		target.beginClose();
		await closing;
		await expect(
			target.admit({ operationId: "new", kind: "execution", control: fixtureControl() }),
		).rejects.toBeInstanceOf(LifecycleStateError);
		const gate = await target.enterWallet({ lease, purpose: "repair", control: fixtureControl() });
		gate.release();
		target.pause({ wallet: first, operationId: "other", leaseId: "lease", reason: "funding" });
		const overlapping = await target.enterWallet({
			lease,
			purpose: "repair",
			control: fixtureControl(),
		});
		overlapping.release();
		target.resume({ wallet: first, operationId: "op-1", leaseId: "lease", reason: "quarantine" });
		const funded = await target.enterWallet({
			lease,
			purpose: "repair",
			control: fixtureControl(),
		});
		funded.release();
		target.resume({ wallet: first, operationId: "other", leaseId: "lease", reason: "funding" });
		const resumed = await target.enterWallet({
			lease,
			purpose: "repair",
			control: fixtureControl(),
		});
		resumed.release();
	});

	it("rejects queued admission on close but retains gate access for an existing lease", async () => {
		const target = controller(new FakeClock());
		const lease = await target.admit({
			operationId: "op-1",
			kind: "execution",
			control: fixtureControl(),
		});
		const queued = target.admit({
			operationId: "op-2",
			kind: "execution",
			control: fixtureControl(),
		});
		const rejection = expect(queued).rejects.toBeInstanceOf(LifecycleStateError);
		target.beginClose();
		await rejection;
		const gate = await target.enterWallet({ lease, purpose: "initial", control: fixtureControl() });
		gate.release();
		lease.release();
	});

	it("lets a gate already queued by an admitted lease finish after close begins", async () => {
		const target = controller(new FakeClock(), { maxInFlight: 2 });
		const firstLease = await target.admit({
			operationId: "op-1",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		const secondLease = await target.admit({
			operationId: "op-2",
			wallet: first,
			kind: "execution",
			control: fixtureControl(),
		});
		const held = await target.enterWallet({
			lease: firstLease,
			purpose: "initial",
			control: fixtureControl(),
		});
		const queued = target.enterWallet({
			lease: secondLease,
			purpose: "initial",
			control: fixtureControl(),
		});
		target.beginClose();
		held.release();
		const granted = await queued;
		expect(granted.operationId).toBe("op-2");
		granted.release();
	});

	it("removes aborted and timed-out queue entries", async () => {
		const clock = new FakeClock();
		const target = controller(clock);
		const lease = await target.admit({
			operationId: "op-1",
			kind: "execution",
			control: fixtureControl(),
		});
		const aborter = new AbortController();
		const aborted = target.admit({
			operationId: "abort",
			kind: "execution",
			control: fixtureControl({ signal: aborter.signal }),
		});
		const cancelled = expect(aborted).rejects.toBeInstanceOf(OperationCancelledError);
		aborter.abort();
		await cancelled;
		const timeout = target.admit({
			operationId: "timeout",
			kind: "execution",
			control: fixtureControl({ deadlineMs: 10 }),
		});
		const expired = expect(timeout).rejects.toBeInstanceOf(DeadlineExceededError);
		clock.advance(10);
		await expired;
		expect(target.stats().queued).toBe(0);
		lease.release();
	});
});
