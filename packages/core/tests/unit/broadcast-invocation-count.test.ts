import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { JsonRpcClient } from "../../src/defaults/json-rpc-transport.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { InvalidTransactionError, OperationCancelledError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import {
	fixtureAttempt,
	fixtureControl,
	fixtureRef,
	TEST_ADDRESS,
} from "../support/reliability-fixtures.js";

afterEach(() => vi.unstubAllGlobals());

function setup() {
	const clock = new FakeClock();
	const executor = new DefaultRpcExecutor({
		clock,
		endpoints: [{ endpointId: "rpc", url: "https://rpc.invalid" }],
		requestTimeoutMs: 1_000,
		cooldownMs: 10,
		maxCooldownMs: 100,
		readMaxAttempts: 1,
	});
	const attempt = fixtureAttempt();
	const methods: string[] = [];
	const fetched = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
		const body = JSON.parse(String(init?.body)) as { id: number; method: string };
		methods.push(body.method);
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				id: body.id,
				result: body.method === "eth_chainId" ? "0x1" : attempt.hash,
			}),
		);
	});
	vi.stubGlobal("fetch", fetched);
	const input = {
		attempt,
		routing: { chainId: 1, wallet: TEST_ADDRESS },
		control: fixtureControl(),
		beforeInvoke: async () => {},
	};
	return { executor, input, methods, fetched };
}

describe("transport invocation notification", () => {
	it("forwards a notification for each engine retry of the same signed bytes", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const engine = new DefaultBroadcastEngine({
			clock,
			rpc,
			retry: {
				maxInvocations: 2,
				timeoutMs: 1_000,
				initialBackoffMs: 0,
				maxBackoffMs: 0,
			},
		});
		rpc.enqueueSend({
			kind: "rejected",
			rejection: {
				code: "unsupported-method",
				cause: { name: "RpcResponseError", message: "unsupported" },
			},
		});
		rpc.enqueueSend({ kind: "accepted", via: "hash" });
		const attempt = fixtureAttempt();
		const onInvoked = vi.fn();
		const result = await engine.broadcast({
			ref: fixtureRef(),
			attempt,
			family: [attempt],
			exposures: [],
			control: fixtureControl(),
			beforeInvoke: async () => {},
			onInvoked,
			onEvidence: async () => {},
		});
		expect(result.outcome).toBe("accepted");
		expect(onInvoked).toHaveBeenCalledTimes(2);
		expect(rpc.sends.map((send) => send.attempt.serialized)).toEqual([
			attempt.serialized,
			attempt.serialized,
		]);
	});
	it("does not count exposure committed before caller cancellation prevents transport", async () => {
		const f = setup();
		const controller = new AbortController();
		const onInvoked = vi.fn();
		await expect(
			f.executor.send({
				...f.input,
				control: fixtureControl({ signal: controller.signal }),
				beforeInvoke: async () => {
					controller.abort();
				},
				onInvoked,
			}),
		).rejects.toBeInstanceOf(OperationCancelledError);
		expect(onInvoked).not.toHaveBeenCalled();
		expect(f.methods).toEqual(["eth_chainId"]);
	});

	it("lets a synchronous handoff guard stop transport without counting a call", async () => {
		const f = setup();
		const onInvoked = vi.fn(() => {
			throw new InvalidTransactionError({ field: "handoff", reason: "mismatch" });
		});
		await f.executor.send({ ...f.input, onInvoked });
		expect(onInvoked).toHaveBeenCalledOnce();
		expect(f.methods).toEqual(["eth_chainId"]);
	});

	it("notifies immediately before fetch and counts synchronous fetch rejection as an attempt", async () => {
		const f = setup();
		const order: string[] = [];
		const ordinary = f.fetched.getMockImplementation();
		f.fetched.mockImplementation((url, init) => {
			const body = JSON.parse(String(init?.body)) as { method: string };
			if (body.method === "eth_chainId") return ordinary!(url, init);
			order.push("fetch");
			throw new InvalidTransactionError({ field: "fetch", reason: "invalid" });
		});
		const evidence = await f.executor.send({
			...f.input,
			onInvoked: () => {
				order.push("invoked");
			},
		});
		expect(evidence.kind).toBe("unknown");
		expect(order).toEqual(["invoked", "fetch"]);
	});

	it("does not notify for transport early cancellation or cached unsupported-method rejection", async () => {
		const f = setup();
		const client = new JsonRpcClient("https://rpc.invalid", 1_000);
		const onInvoked = vi.fn();
		const controller = new AbortController();
		controller.abort();
		await expect(
			client.call("eth_sendRawTransaction", [], controller.signal, onInvoked),
		).rejects.toThrow();
		expect(onInvoked).not.toHaveBeenCalled();
		f.fetched.mockImplementation(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as { id: number };
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: body.id,
					error: { code: -32601, message: "unsupported" },
				}),
			);
		});
		await expect(client.call("eth_sendRawTransaction", [], undefined, onInvoked)).rejects.toThrow();
		await expect(client.call("eth_sendRawTransaction", [], undefined, onInvoked)).rejects.toThrow();
		expect(onInvoked).toHaveBeenCalledOnce();
		expect(f.fetched).toHaveBeenCalledOnce();
	});
});
