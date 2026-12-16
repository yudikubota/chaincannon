import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpcReadValue, rpcWireParams } from "../../src/defaults/json-rpc-codec.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { DeadlineExceededError } from "../../src/error-classes.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import type { InternalSignedAttempt } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";

const HASH = `0x${"a".repeat(64)}` as const;
const OTHER_HASH = `0x${"b".repeat(64)}` as const;
const ADDRESS = `0x${"1".repeat(40)}` as const;
const attempt: InternalSignedAttempt = {
	hash: HASH,
	serialized: "0x1234",
	transaction: {
		chainId: 1,
		address: ADDRESS,
		nonce: 0,
		to: ADDRESS,
		value: 0n,
		data: "0x",
		gas: 21_000n,
		fees: { type: "legacy", gasPrice: 1n },
	},
	createdAtMs: 0,
	attemptIndex: 0,
};

function response(id: number, result: unknown) {
	return { status: 200, json: async () => ({ jsonrpc: "2.0", id, result }) };
}

function rpcError(id: number, message: string) {
	return {
		status: 200,
		json: async () => ({ jsonrpc: "2.0", id, error: { code: -32000, message } }),
	};
}

describe("DefaultRpcExecutor", () => {
	const clock = new FakeClock();
	const fetchMock = vi.fn();
	const endpoints = [
		{ endpointId: "one", url: "https://one.example/SECRET" },
		{ endpointId: "two", url: "https://two.example/SECRET" },
	];
	let executor: DefaultRpcExecutor;
	let controller: AbortController;

	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal("fetch", fetchMock);
		controller = new AbortController();
		executor = new DefaultRpcExecutor({
			clock,
			endpoints,
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 3,
		});
	});

	afterEach(() => vi.unstubAllGlobals());

	function control() {
		return { signal: controller.signal, deadlineMs: clock.now() + 10_000 };
	}

	function send(excludeEndpointIds: string[] = []) {
		return executor.send({
			attempt,
			routing: { chainId: 1, wallet: ADDRESS, excludeEndpointIds },
			control: control(),
			beforeInvoke: async () => {},
		});
	}

	it("accepts the exact returned hash and keeps credentials out of evidence", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(response(body.id, body.method === "eth_chainId" ? "0x1" : HASH));
		});
		const evidence = await send();
		expect(evidence).toMatchObject({ kind: "accepted", via: "hash", endpointId: "one" });
		expect(JSON.stringify(evidence)).not.toContain("SECRET");
	});

	it("marks a mismatched returned hash unknown and opens the breaker on the second", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(response(body.id, body.method === "eth_chainId" ? "0x1" : OTHER_HASH));
		});
		expect(await send()).toMatchObject({ kind: "unknown", endpointId: "one" });
		// One hard failure only lowers the score; docs/design/provider-health.md §4.
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 1 });
		expect(await send()).toMatchObject({ kind: "unknown", endpointId: "one" });
		expect(executor.health()[0]).toMatchObject({ state: "cooldown", failures: 2 });
	});

	it("treats already known as acceptance of submitted bytes", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? response(body.id, "0x1")
					: rpcError(body.id, "already known"),
			);
		});
		expect(await send()).toMatchObject({ kind: "accepted", via: "already-known", hash: HASH });
	});

	it("excludes the failed pinned endpoint on the next invocation", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(response(body.id, body.method === "eth_chainId" ? "0x1" : OTHER_HASH));
		});
		const failed = await send();
		const next = await send([failed.endpointId]);
		expect(next.endpointId).toBe("two");
	});

	it("quarantines endpoints on the wrong chain", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				response(
					body.id,
					body.method === "eth_chainId" ? (url.includes("one") ? "0x2" : "0x1") : HASH,
				),
			);
		});
		expect(await send()).toMatchObject({ kind: "accepted", endpointId: "two" });
		expect(executor.health()[0]?.state).toBe("quarantined");
	});

	it("retries a typed read on another endpoint", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(response(body.id, "0x1"));
			return url.includes("one")
				? Promise.reject(new Error("connection reset"))
				: Promise.resolve(response(body.id, "0x2a"));
		});
		const result = await executor.read({
			method: "eth_getTransactionCount",
			params: [ADDRESS, "pending"],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(result).toMatchObject({ value: 42, endpointId: "two" });
	});

	it("reports unsupported read methods as rejected with their RPC code", async () => {
		const single = new DefaultRpcExecutor({
			clock,
			endpoints: [endpoints[0] as (typeof endpoints)[number]],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 1,
		});
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? response(body.id, "0x1")
					: {
							status: 200,
							json: async () => ({
								jsonrpc: "2.0",
								id: body.id,
								error: { code: -32601, message: "method not found" },
							}),
						},
			);
		});
		const pending = single.read({
			method: "eth_maxPriorityFeePerGas",
			params: [],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(pending).rejects.toMatchObject({
			details: { kind: "rejected", rpcCode: -32601, possibleExposure: false },
		});
		await expect(pending).rejects.toBeInstanceOf(RpcRequestError);
		const repeated = single.read({
			method: "eth_maxPriorityFeePerGas",
			params: [],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(repeated).rejects.toMatchObject({
			details: { kind: "rejected", rpcCode: -32601, possibleExposure: false },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("keeps the unsupported error when every endpoint lacks a read method", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? response(body.id, "0x1")
					: {
							status: 200,
							json: async () => ({
								jsonrpc: "2.0",
								id: body.id,
								error: { code: -32601, message: "method not found" },
							}),
						},
			);
		});
		const pending = executor.read({
			method: "eth_maxPriorityFeePerGas",
			params: [],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(pending).rejects.toMatchObject({
			details: { kind: "rejected", rpcCode: -32601, possibleExposure: false },
		});
		expect(executor.health().map((item) => item.unsupportedMethods)).toEqual([
			["eth_maxPriorityFeePerGas"],
			["eth_maxPriorityFeePerGas"],
		]);
	});

	it("waits abortably when every endpoint is cooling down", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(response(body.id, body.method === "eth_chainId" ? "0x1" : OTHER_HASH));
		});
		for (let index = 0; index < 4; index++) await send();
		expect(executor.health().map((item) => item.state)).toEqual(["cooldown", "cooldown"]);
		const pending = send();
		await Promise.resolve();
		controller.abort();
		await expect(pending).rejects.toThrow();
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("keeps caller endpoint exclusions across read retries", async () => {
		let reads = 0;
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(response(body.id, "0x1"));
			if (url.includes("one")) throw new Error("Excluded endpoint was called");
			reads++;
			return reads <= 2
				? Promise.reject(new Error("temporary failure"))
				: Promise.resolve(response(body.id, "0x2a"));
		});
		const pending = executor.read({
			method: "eth_getTransactionCount",
			params: [ADDRESS, "pending"],
			routing: { chainId: 1, excludeEndpointIds: ["one"] },
			control: control(),
		});
		for (let turn = 0; turn < 40; turn++) await Promise.resolve();
		// The second consecutive failure opens "two" for min(cooldownMs, 2 s); "one" stays excluded.
		expect(reads).toBe(2);
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(100);
		expect((await pending).endpointId).toBe("two");
		expect(reads).toBe(3);
	});

	it("falls back to an excluded endpoint when it is the only viable one", async () => {
		const single = new DefaultRpcExecutor({
			clock,
			endpoints: [endpoints[0] as (typeof endpoints)[number]],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 1,
		});
		let sends = 0;
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(response(body.id, "0x1"));
			return Promise.resolve(response(body.id, sends++ < 2 ? OTHER_HASH : HASH));
		});
		const input = {
			attempt,
			routing: { chainId: 1, excludeEndpointIds: ["one"] },
			control: control(),
			beforeInvoke: async () => {},
		};
		expect(await single.send(input)).toMatchObject({ kind: "unknown" });
		expect(await single.send(input)).toMatchObject({ kind: "unknown" });
		const pending = single.send(input);
		for (let turn = 0; turn < 10; turn++) await Promise.resolve();
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(100);
		const evidence = await pending;
		expect(evidence).toMatchObject({ kind: "accepted", endpointId: "one" });
		expect(sends).toBe(3);
	});

	it("uses each caller's deadline while concurrent chain checks are pending", async () => {
		const single = new DefaultRpcExecutor({
			clock,
			endpoints: [endpoints[0] as (typeof endpoints)[number]],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 1,
		});
		fetchMock.mockImplementation(() => new Promise(() => {}));
		const firstController = new AbortController();
		const secondController = new AbortController();
		const input = { method: "eth_chainId" as const, params: [] as const, routing: { chainId: 1 } };
		const first = single.read({
			...input,
			control: { signal: firstController.signal, deadlineMs: clock.now() + 1_000 },
		});
		const second = single.read({
			...input,
			control: { signal: secondController.signal, deadlineMs: clock.now() + 50 },
		});
		const firstRejected = expect(first).rejects.toThrow();
		const secondRejected = expect(second).rejects.toBeInstanceOf(DeadlineExceededError);
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		clock.advance(50);
		await secondRejected;
		firstController.abort();
		await firstRejected;
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("marks unsupported send capability while retaining endpoint reads", async () => {
		const single = new DefaultRpcExecutor({
			clock,
			endpoints: [endpoints[0] as (typeof endpoints)[number]],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 1,
		});
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(response(body.id, "0x1"));
			if (body.method === "eth_sendRawTransaction")
				return Promise.resolve({
					status: 200,
					json: async () => ({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32601, message: "method not found" },
					}),
				});
			return Promise.resolve(response(body.id, "0x2a"));
		});
		const evidence = await single.send({
			attempt,
			routing: { chainId: 1 },
			control: control(),
			beforeInvoke: async () => {},
		});
		expect(evidence).toMatchObject({ kind: "rejected", rejection: { code: "unsupported-method" } });
		expect(single.health()[0]).toMatchObject({
			state: "eligible",
			unsupportedMethods: ["eth_sendRawTransaction"],
		});
		const balance = await single.read({
			method: "eth_getBalance",
			params: [ADDRESS],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(balance.value).toBe(42n);
	});
});

describe("RPC response validation", () => {
	it("adds latest block tag to balance reads", () => {
		expect(rpcWireParams("eth_getBalance", [ADDRESS])).toEqual([ADDRESS, "latest"]);
		const intent = {
			chainId: 1,
			address: ADDRESS,
			to: ADDRESS,
			value: 5n,
			data: "0x",
			fees: { type: "eip1559", maxFeePerGas: 9n, maxPriorityFeePerGas: 1n },
		} as const;
		// Fee fields would make nodes cap gas by balance and break estimation for underfunded wallets.
		const [tx] = rpcWireParams("eth_estimateGas", [intent, 7]) as [Record<string, unknown>];
		expect(tx).toEqual({ from: ADDRESS, to: ADDRESS, value: "0x5", data: "0x" });
	});
	const receipt = {
		transactionHash: HASH,
		blockNumber: "0x1",
		blockHash: OTHER_HASH,
		status: "0x1",
		gasUsed: "0x5208",
		effectiveGasPrice: "0x1",
	};

	it("rejects receipt status values outside zero and one", () => {
		expect(() => rpcReadValue("eth_getTransactionReceipt", { ...receipt, status: "0x2" })).toThrow(
			"status",
		);
	});

	it("rejects malformed receipt hashes", () => {
		expect(() =>
			rpcReadValue("eth_getTransactionReceipt", { ...receipt, blockHash: "0x1234" }),
		).toThrow("hash");
	});
});
