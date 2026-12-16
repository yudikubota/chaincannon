import { describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { DeadlineExceededError } from "../../src/error-classes.js";
import type { BroadcastInput } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureAttempt, fixtureRef } from "../support/reliability-fixtures.js";

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 20; index++) await Promise.resolve();
}

function setup(timeoutMs: number) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const engine = new DefaultBroadcastEngine({
		clock,
		rpc,
		retry: { maxInvocations: 3, timeoutMs, initialBackoffMs: 250, maxBackoffMs: 1_000 },
	});
	const controller = new AbortController();
	const attempt = fixtureAttempt();
	const input: BroadcastInput = {
		ref: fixtureRef(),
		attempt,
		family: [attempt],
		exposures: [],
		control: { signal: controller.signal, deadlineMs: 30_000 },
		beforeInvoke: vi.fn(async () => undefined),
		onEvidence: vi.fn(async () => undefined),
	};
	return { clock, rpc, engine, controller, input };
}

function enqueueUnknown(rpc: FakeRpcExecutor, count: number): void {
	for (let index = 0; index < count; index++) {
		rpc.enqueueSend({ kind: "unknown", cause: { name: "Timeout", message: "timed out" } });
		rpc.enqueueRead("eth_getTransactionReceipt", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		rpc.enqueueRead("eth_getTransactionByHash", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
	}
}

describe("DefaultBroadcastEngine budgets", () => {
	it("uses three invocations with growing backoff inside 30 seconds", async () => {
		const { clock, rpc, engine, input } = setup(30_000);
		enqueueUnknown(rpc, 3);
		const pending = engine.broadcast(input);
		await flushMicrotasks();
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(250);
		await flushMicrotasks();
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(500);
		expect(await pending).toMatchObject({ outcome: "unknown", reason: "budget" });
		expect(rpc.invocations.map((invocation) => invocation.invokedAtMs)).toEqual([0, 250, 750]);
		expect(rpc.sends).toHaveLength(3);
	});

	it("stops before a backoff would exceed the broadcast deadline", async () => {
		const { clock, rpc, engine, input } = setup(400);
		enqueueUnknown(rpc, 2);
		const pending = engine.broadcast(input);
		await flushMicrotasks();
		clock.advance(250);
		expect(await pending).toMatchObject({ outcome: "unknown", reason: "budget" });
		expect(rpc.sends).toHaveLength(2);
		expect(clock.now()).toBe(250);
	});

	it("aborts a backoff after possible exposure", async () => {
		const { clock, rpc, engine, controller, input } = setup(30_000);
		enqueueUnknown(rpc, 1);
		const pending = engine.broadcast(input);
		await flushMicrotasks();
		expect(clock.pendingSleeps()).toBe(1);
		controller.abort();
		expect(await pending).toMatchObject({ outcome: "unknown", reason: "cancelled" });
		expect(rpc.sends).toHaveLength(1);
	});

	it("throws before an invocation when the broadcast deadline has passed", async () => {
		const { rpc, engine, input } = setup(0);
		await expect(engine.broadcast(input)).rejects.toBeInstanceOf(DeadlineExceededError);
		expect(rpc.sends).toHaveLength(0);
		expect(input.beforeInvoke).not.toHaveBeenCalled();
	});
});
