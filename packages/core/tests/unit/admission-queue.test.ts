import { describe, expect, it, vi } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import { AdmissionQueues, type PendingAdmission } from "../../src/defaults/admission-queue.js";
import { QueueCapacityError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

function entry(operationId: string, waitingOn: PendingAdmission["waitingOn"]): PendingAdmission {
	return {
		input: { operationId, kind: "execution", control: fixtureControl() },
		resolve: vi.fn(),
		reject: vi.fn(),
		cleanup: () => {},
		done: false,
		waitingOn,
	};
}

describe("AdmissionQueues", () => {
	it("keeps an entry in place when the destination queue is full", () => {
		const queues = new AdmissionQueues(1);
		const waiting = entry("capacity", "capacity");
		const paused = entry("paused", "pause");
		queues.add(waiting);
		queues.add(paused);
		queues.move(paused, "capacity");
		expect(paused.waitingOn).toBe("pause");
		expect(queues.length("capacity")).toBe(1);
		queues.remove(waiting);
		queues.move(paused, "capacity");
		expect(paused.waitingOn).toBe("capacity");
	});
});

describe("resume flood", () => {
	it("never exceeds either queue cap and serves resumed waiters after earlier ones", async () => {
		const [w1, w2] = [1, 2].map((index) =>
			fixtureWallet({ address: `0x${String(index).repeat(40)}` as const }),
		);
		if (!w1 || !w2) return expect.fail("fixture wallets missing");
		const admission = new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: [w1, w2],
			maintenanceWallets: [],
			maxInFlight: 1,
			maxTrackedOperations: 10,
			maxQueuedSubmissions: 2,
			maintenanceSlots: 1,
		});
		const control = fixtureControl({ deadlineMs: 60_000 });
		const admit = (operationId: string, wallet?: typeof w1) =>
			admission.admit({ operationId, wallet, kind: "execution", control });
		const pause = {
			wallet: w2,
			operationId: "stuck",
			leaseId: "lease",
			reason: "quarantine",
		} as const;
		let lease = await admit("holder", w1);
		admission.pause(pause);
		const order: string[] = [];
		const waiters = new Map(
			[
				["p1", w2],
				["p2", w2],
				["c1", w1],
				["c2", w1],
			].map(([id, wallet]) => {
				const pending = admit(id as string, wallet as typeof w1);
				void pending.then(() => order.push(id as string));
				return [id as string, pending] as const;
			}),
		);
		admission.resume(pause);
		expect(admission.stats().queued).toBe(4);
		await expect(admit("c3", w1)).rejects.toBeInstanceOf(QueueCapacityError);
		const queues = (admission as unknown as { queues: AdmissionQueues }).queues;
		expect([queues.length("capacity"), queues.length("pause")]).toEqual([2, 2]);
		for (const id of ["c1", "c2", "p1", "p2"]) {
			lease.release();
			const next = waiters.get(id);
			if (!next) return expect.fail(`missing waiter ${id}`);
			lease = await next;
		}
		expect(order).toEqual(["c1", "c2", "p1", "p2"]);
		lease.release();
	});
});
