import { describe, expect, it, vi } from "vitest";
import { probeKnownHashes } from "../../src/defaults/broadcast-probe.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import type { BroadcastInput, RpcHealthSnapshot } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureAttempt, fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

function input(): BroadcastInput {
	const attempt = fixtureAttempt();
	return {
		ref: fixtureRef(),
		attempt,
		family: [attempt],
		exposures: [],
		control: fixtureControl({ deadlineMs: 30_000 }),
		beforeInvoke: async () => undefined,
		onEvidence: async () => undefined,
	};
}

function health(endpointId: string, state: RpcHealthSnapshot["state"]): RpcHealthSnapshot {
	return { endpointId, endpointLabel: endpointId, state, failures: 0, unsupportedMethods: [] };
}

describe("broadcast probes", () => {
	it("includes the just-failed cooling endpoint with short read deadlines", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		vi.spyOn(rpc, "health").mockReturnValue([
			health("fake-rpc", "cooldown"),
			health("unrelated", "quarantined"),
		]);
		rpc.enqueueRead("eth_getTransactionReceipt", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "fake-rpc",
			observedAtMs: 0,
		});
		rpc.enqueueRead("eth_getTransactionByHash", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "fake-rpc",
			observedAtMs: 0,
		});
		expect(await probeKnownHashes(input(), rpc, clock, 30_000, "fake-rpc")).toBeUndefined();
		expect(rpc.reads.map((read) => read.method)).toEqual([
			"eth_getTransactionReceipt",
			"eth_getTransactionByHash",
		]);
		expect(rpc.reads.every((read) => read.control.deadlineMs === 2_000)).toBe(true);
	});

	it("leaves the rest of the broadcast budget after stalled reads", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		vi.spyOn(rpc, "health").mockReturnValue([
			health("fake-rpc", "cooldown"),
			health("other", "eligible"),
		]);
		const stalled = async (read: { control: { deadlineMs: number } }): Promise<never> => {
			clock.advance(read.control.deadlineMs - clock.now());
			throw new RpcRequestError({
				kind: "timeout",
				method: "probe",
				endpointId: "fake-rpc",
				endpointLabel: "fake-rpc",
				possibleExposure: false,
			});
		};
		rpc.enqueueReadStep("eth_getTransactionReceipt", stalled);
		rpc.enqueueReadStep("eth_getTransactionByHash", stalled);
		rpc.enqueueReadStep("eth_getTransactionReceipt", stalled);
		expect(await probeKnownHashes(input(), rpc, clock, 30_000, "fake-rpc")).toBeUndefined();
		expect(clock.now()).toBe(5_000);
		expect(rpc.reads).toHaveLength(3);
	});
});
