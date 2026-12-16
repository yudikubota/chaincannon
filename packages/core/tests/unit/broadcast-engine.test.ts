import { describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { OperationCancelledError } from "../../src/error-classes.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import type { BroadcastRetryOptions } from "../../src/interfaces/broadcast-engine.js";
import type { BroadcastInput, RpcRejection } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureAttempt, fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

const retry: BroadcastRetryOptions = {
	maxInvocations: 1,
	timeoutMs: 30_000,
	initialBackoffMs: 0,
	maxBackoffMs: 0,
};

function setup(maxInvocations = 1) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const engine = new DefaultBroadcastEngine({ clock, rpc, retry: { ...retry, maxInvocations } });
	const attempt = fixtureAttempt();
	const input: BroadcastInput = {
		ref: fixtureRef(),
		attempt,
		family: [attempt],
		exposures: [],
		control: fixtureControl({ deadlineMs: 30_000 }),
		beforeInvoke: vi.fn(async () => undefined),
		onEvidence: vi.fn(async () => undefined),
	};
	return { clock, rpc, engine, input };
}

function rejection(code: RpcRejection["code"]): RpcRejection {
	return { code, cause: { name: "RpcResponseError", message: code } };
}

function enqueueEmptyProbe(rpc: FakeRpcExecutor, hashes = 1): void {
	for (let index = 0; index < hashes; index++) {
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

describe("DefaultBroadcastEngine", () => {
	it.each(["hash", "already-known"] as const)("accepts %s evidence", async (via) => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "accepted", via });
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "accepted",
			hash: input.attempt.hash,
		});
		expect(input.beforeInvoke).toHaveBeenCalledTimes(1);
		expect(input.onEvidence).toHaveBeenCalledTimes(1);
	});

	it("finds a transaction after a timeout and retries no bytes", async () => {
		const { rpc, engine, input } = setup(3);
		rpc.enqueueSend({ kind: "unknown", cause: { name: "Timeout", message: "timed out" } });
		rpc.enqueueRead("eth_getTransactionReceipt", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		rpc.enqueueRead("eth_getTransactionByHash", {
			value: {
				hash: input.attempt.hash,
				chainId: 1,
				from: input.attempt.transaction.address,
				nonce: 0,
				to: input.attempt.transaction.to,
				input: "0x",
				value: 0n,
				blockHash: null,
			},
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "accepted",
			hash: input.attempt.hash,
		});
		expect(rpc.sends).toHaveLength(1);
	});

	it("does not trust a transaction lookup with different identity", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "unknown", cause: { name: "Malformed", message: "hash mismatch" } });
		rpc.enqueueRead("eth_getTransactionReceipt", {
			value: null,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		rpc.enqueueRead("eth_getTransactionByHash", {
			value: {
				hash: input.attempt.hash,
				chainId: 1,
				from: input.attempt.transaction.address,
				nonce: 1,
				to: input.attempt.transaction.to,
				input: "0x",
				value: 0n,
				blockHash: null,
			},
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		expect(await engine.broadcast(input)).toMatchObject({ outcome: "unknown", reason: "budget" });
	});

	it("treats nonce too low with no receipt as a conflict", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("nonce-too-low") });
		enqueueEmptyProbe(rpc);
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "nonce-conflict",
		});
	});

	it("accepts a family receipt after nonce too low", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("nonce-too-low") });
		rpc.enqueueRead("eth_getTransactionReceipt", {
			value: {
				transactionHash: input.attempt.hash,
				blockNumber: 2,
				blockHash: "0xabc",
				status: 1,
				gasUsed: 21_000n,
				effectiveGasPrice: 1n,
			},
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		rpc.enqueueRead("eth_getBlockByNumber", {
			value: {
				number: 2,
				hash: "0xabc",
				timestampSeconds: 123,
				gasLimit: 30_000_000n,
				transactions: [input.attempt.hash],
			},
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "accepted",
			inclusion: { blockTimestampSeconds: 123 },
		});
	});

	it("quarantines replacement underpriced without an exposed predecessor", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("replacement-underpriced") });
		enqueueEmptyProbe(rpc);
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "nonce-conflict",
		});
	});

	it("keeps a known predecessor when replacement is underpriced", async () => {
		const { rpc, engine, input } = setup();
		const predecessor = fixtureAttempt({ hash: "0xdef" });
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("replacement-underpriced") });
		enqueueEmptyProbe(rpc, 2);
		const result = await engine.broadcast({
			...input,
			family: [predecessor, input.attempt],
			exposures: [
				{
					hash: predecessor.hash,
					invocationCount: 1,
					rejectionCount: 0,
					uncertain: true,
					accepted: false,
				},
			],
		});
		expect(result).toMatchObject({ outcome: "unknown", reason: "underpriced" });
	});

	it.each([
		"gas-underpriced",
		"intrinsic-gas",
		"insufficient-funds",
		"invalid-transaction",
	] as const)("definitively rejects %s without earlier exposure", async (code) => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection(code) });
		expect(await engine.broadcast(input)).toMatchObject({ outcome: "definitively-rejected" });
	});

	it("later rejection does not erase earlier uncertainty", async () => {
		const { rpc, engine, input } = setup(2);
		rpc.enqueueSend({ kind: "unknown", cause: { name: "Transport", message: "reset" } });
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("insufficient-funds") });
		enqueueEmptyProbe(rpc);
		expect(await engine.broadcast(input)).toMatchObject({ outcome: "unknown", reason: "budget" });
		expect(rpc.sends[1]?.attempt.serialized).toBe(input.attempt.serialized);
		expect(rpc.sends[1]?.routing.excludeEndpointIds).toEqual(["fake-rpc"]);
	});

	it("definitively refuses nonce too high without earlier exposure", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("nonce-too-high") });
		const result = await engine.broadcast(input);
		expect(result.outcome).toBe("definitively-rejected");
	});

	it("definitively refuses an unsupported method when no endpoint invoked accepted bytes", async () => {
		const { rpc, engine, input } = setup();
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("unsupported-method") });
		expect((await engine.broadcast(input)).outcome).toBe("definitively-rejected");
	});

	it.each(["timeout", "connection reset", "malformed body", "HTTP failure"])(
		"keeps %s ambiguous after a null probe",
		async (message) => {
			const { rpc, engine, input } = setup();
			rpc.enqueueSend({ kind: "unknown", cause: { name: "RpcRequestError", message } });
			enqueueEmptyProbe(rpc);
			expect(await engine.broadcast(input)).toMatchObject({ outcome: "unknown", reason: "budget" });
		},
	);

	it("retries an unsupported submission method on another endpoint", async () => {
		const { rpc, engine, input } = setup(2);
		rpc.enqueueSend({ kind: "rejected", rejection: rejection("unsupported-method") });
		rpc.enqueueSend({ kind: "accepted", via: "hash" });
		expect(await engine.broadcast(input)).toMatchObject({ outcome: "accepted" });
		expect(rpc.sends[1]?.routing.excludeEndpointIds).toEqual(["fake-rpc"]);
	});

	it("propagates endpoint selection failure before invocation", async () => {
		const { rpc, engine, input } = setup();
		vi.spyOn(rpc, "send").mockRejectedValue(
			new RpcRequestError({
				kind: "transport",
				method: "eth_sendRawTransaction",
				endpointId: "",
				endpointLabel: "rpc",
				possibleExposure: false,
			}),
		);
		await expect(engine.broadcast(input)).rejects.toBeInstanceOf(RpcRequestError);
		expect(input.beforeInvoke).not.toHaveBeenCalled();
	});

	it("propagates pre-invocation cancellation", async () => {
		const { rpc, engine, input } = setup();
		const cancelled = new OperationCancelledError({ stage: "broadcast", reason: "caller" });
		rpc.enqueueSend({ kind: "accepted", via: "hash" });
		await expect(
			engine.broadcast({
				...input,
				beforeInvoke: async () => {
					throw cancelled;
				},
			}),
		).rejects.toBe(cancelled);
	});
});
