import { describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import type { BroadcastInput, RpcRejection } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureAttempt, fixtureControl, fixtureRef } from "../support/reliability-fixtures.js";

function setup(code: RpcRejection["code"]) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const first = fixtureAttempt({ hash: "0xabc" });
	const second = fixtureAttempt({ hash: "0xdef" });
	const input: BroadcastInput = {
		ref: fixtureRef({ hashes: [first.hash, second.hash] }),
		attempt: second,
		family: [first, second],
		exposures: [
			{ hash: first.hash, invocationCount: 1, rejectionCount: 0, uncertain: false, accepted: true },
		],
		control: fixtureControl({ deadlineMs: 30_000 }),
		beforeInvoke: vi.fn(async () => {}),
		onEvidence: vi.fn(async () => {}),
	};
	rpc.enqueueSend({
		kind: "rejected",
		rejection: { code, cause: { name: "RpcError", message: "Rejected" } },
	});
	const engine = new DefaultBroadcastEngine({
		clock,
		rpc,
		retry: { maxInvocations: 1, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
	});
	return { clock, engine, rpc, input, first, second };
}

function receipt(value: ReturnType<typeof setup>["first"]["hash"] | null) {
	return {
		value: value
			? {
					transactionHash: value,
					blockNumber: 2,
					blockHash: "0x123" as const,
					status: 1 as const,
					gasUsed: 21_000n,
					effectiveGasPrice: 1n,
				}
			: null,
		endpointId: "fake-rpc",
		endpointLabel: "https://fake.invalid",
		observedAtMs: 0,
	};
}

describe("accepted family after a later rejected send", () => {
	it("retains accepted bytes when every unsupported-method retry is refused", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		rpc.enqueueSend({
			kind: "rejected",
			rejection: {
				code: "unsupported-method",
				cause: { name: "RpcError", message: "Unsupported" },
			},
		});
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "predecessor-rejected",
		});
		expect(rpc.sends).toHaveLength(2);
	});

	it("returns a definite refusal when every unsupported-method retry refused first exposure", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		rpc.enqueueSend({
			kind: "rejected",
			rejection: {
				code: "unsupported-method",
				cause: { name: "RpcError", message: "Unsupported" },
			},
		});
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(await engine.broadcast({ ...input, exposures: [] })).toMatchObject({
			outcome: "definitively-rejected",
			rejection: { code: "unsupported-method" },
		});
	});

	it("retains the predecessor at the retry deadline after a definite refusal", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(
			await engine.broadcast({
				...input,
				onEvidence: async () => {
					clock.advance(30_000);
				},
			}),
		).toMatchObject({ outcome: "unknown", reason: "predecessor-rejected" });
	});

	it("keeps the accepted family when a later invocation stays unknown", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		rpc.enqueueSend({ kind: "unknown", cause: { name: "Timeout", message: "Timed out" } });
		for (let index = 0; index < 2; index++) {
			rpc.enqueueRead("eth_getTransactionReceipt", receipt(null));
			rpc.enqueueRead("eth_getTransactionByHash", {
				value: null,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake.invalid",
				observedAtMs: 0,
			});
		}
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "predecessor-accepted",
		});
	});

	it("keeps the accepted family after a committed transport failure", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		const scripted = rpc.send.bind(rpc);
		vi.spyOn(rpc, "send")
			.mockImplementationOnce((request) => scripted(request))
			.mockImplementationOnce(async (request) => {
				expect(request.routing.excludeEndpointIds).toEqual(["fake-rpc"]);
				await request.beforeInvoke({
					hash: request.attempt.hash,
					invocationId: "lost-response",
					invokedAtMs: 0,
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
				});
				throw new RpcRequestError({
					kind: "transport",
					method: "eth_sendRawTransaction",
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
					possibleExposure: true,
				});
			});
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "predecessor-accepted",
		});
	});

	it("retains the accepted predecessor when a retry fails before invocation", async () => {
		const { clock, rpc, input } = setup("unsupported-method");
		const scripted = rpc.send.bind(rpc);
		vi.spyOn(rpc, "send")
			.mockImplementationOnce((request) => scripted(request))
			.mockImplementationOnce(async (request) => {
				expect(request.routing.excludeEndpointIds).toEqual(["fake-rpc"]);
				throw new RpcRequestError({
					kind: "transport",
					method: "eth_sendRawTransaction",
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
					possibleExposure: false,
				});
			});
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: { maxInvocations: 2, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
		});
		expect(await engine.broadcast(input)).toMatchObject({
			outcome: "unknown",
			reason: "predecessor-rejected",
		});
	});

	it.each(["insufficient-funds", "nonce-too-low", "replacement-underpriced"] as const)(
		"keeps the accepted predecessor after %s",
		async (code) => {
			const { engine, rpc, input } = setup(code);
			if (code !== "insufficient-funds") {
				rpc.enqueueRead("eth_getTransactionReceipt", receipt(null));
				rpc.enqueueRead("eth_getTransactionReceipt", receipt(null));
				rpc.enqueueRead("eth_getTransactionByHash", {
					value: null,
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
					observedAtMs: 0,
				});
				rpc.enqueueRead("eth_getTransactionByHash", {
					value: null,
					endpointId: "fake-rpc",
					endpointLabel: "https://fake.invalid",
					observedAtMs: 0,
				});
			}
			expect(await engine.broadcast(input)).toMatchObject({
				outcome: "unknown",
				reason: "predecessor-rejected",
			});
		},
	);

	it("finds a later family receipt before an earlier pending transaction", async () => {
		const { engine, rpc, input, second } = setup("nonce-too-low");
		rpc.enqueueRead("eth_getTransactionReceipt", receipt(null));
		rpc.enqueueRead("eth_getTransactionReceipt", receipt(second.hash));
		rpc.enqueueRead("eth_getBlockByNumber", {
			value: {
				number: 2,
				hash: "0x123",
				timestampSeconds: 10,
				gasLimit: 30_000_000n,
				transactions: [second.hash],
			},
			endpointId: "fake-rpc",
			endpointLabel: "https://fake.invalid",
			observedAtMs: 0,
		});
		expect(await engine.broadcast(input)).toMatchObject({ outcome: "accepted", hash: second.hash });
		expect(rpc.reads.every((read) => read.method !== "eth_getTransactionByHash")).toBe(true);
	});
});
