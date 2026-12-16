import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcResponseError } from "../../src/defaults/json-rpc-errors.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { rejectionOf } from "../../src/defaults/rpc-executor-errors.js";
import { DeadlineExceededError } from "../../src/error-classes.js";
import type { InternalSignedAttempt } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";

const HASH = `0x${"a".repeat(64)}` as const;
const BLOCK_HASH = `0x${"b".repeat(64)}` as const;
const ADDRESS = `0x${"1".repeat(40)}` as const;
const endpoints = [
	{ endpointId: "one", url: "https://one.example/SECRET" },
	{ endpointId: "two", url: "https://two.example/SECRET" },
];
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

function result(id: number, value: unknown) {
	return { status: 200, json: async () => ({ jsonrpc: "2.0", id, result: value }) };
}

function error(id: number, code: number, message: string) {
	return { status: 200, json: async () => ({ jsonrpc: "2.0", id, error: { code, message } }) };
}

describe("DefaultRpcExecutor response handling", () => {
	let clock: FakeClock;
	let fetchMock: ReturnType<typeof vi.fn>;
	let executor: DefaultRpcExecutor;
	let controller: AbortController;

	beforeEach(() => {
		clock = new FakeClock();
		fetchMock = vi.fn();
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

	function control(deadlineMs = 1_000) {
		return { signal: controller.signal, deadlineMs: clock.now() + deadlineMs };
	}

	function send(beforeInvoke: () => Promise<void> = async () => {}) {
		return executor.send({ attempt, routing: { chainId: 1 }, control: control(), beforeInvoke });
	}

	it("returns a code 3 revert as a nonretryable typed read rejection without cooling", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? result(body.id, "0x1")
					: error(body.id, 3, "execution reverted"),
			);
		});
		const pending = executor.read({
			method: "eth_getBalance",
			params: [ADDRESS],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(pending).rejects.toMatchObject({
			details: { kind: "rejected", rpcCode: 3, possibleExposure: false },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("retries header not found on another endpoint without cooldown", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(result(body.id, "0x1"));
			if (url.includes("one")) return Promise.resolve(error(body.id, -32000, "header not found"));
			return Promise.resolve(
				result(body.id, {
					number: "0x1",
					hash: BLOCK_HASH,
					timestamp: "0x1",
					gasLimit: "0x5208",
					transactions: [],
				}),
			);
		});
		const read = await executor.read({
			method: "eth_getBlockByNumber",
			params: [1],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(read.endpointId).toBe("two");
		expect(read.value?.number).toBe(1);
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("returns a code 3 send rejection without cooling", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? result(body.id, "0x1")
					: error(body.id, 3, "execution reverted"),
			);
		});
		expect(await send()).toMatchObject({
			kind: "rejected",
			rejection: { code: "invalid-transaction", rpcCode: 3 },
		});
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it.each(["known transaction", "already imported", "already_exists: transaction"])(
		"accepts provider response %s",
		async (message) => {
			fetchMock.mockImplementation((_url: string, init: RequestInit) => {
				const body = JSON.parse(init.body as string);
				return Promise.resolve(
					body.method === "eth_chainId" ? result(body.id, "0x1") : error(body.id, -32000, message),
				);
			});
			expect(await send()).toMatchObject({ kind: "accepted", via: "already-known" });
		},
	);

	it("does not cool an endpoint for an unclassified valid RPC error", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? result(body.id, "0x1")
					: error(body.id, -32000, "provider rejected"),
			);
		});
		expect(await send()).toMatchObject({ kind: "unknown" });
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("probes a targeted cooling endpoint immediately for transaction evidence", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(result(body.id, "0x1"));
			return Promise.resolve(
				result(body.id, body.method === "eth_sendRawTransaction" ? BLOCK_HASH : null),
			);
		});
		const sendOnOne = () =>
			executor.send({
				attempt,
				routing: { chainId: 1, excludeEndpointIds: ["two"] },
				control: control(),
				beforeInvoke: async () => {},
			});
		expect(await sendOnOne()).toMatchObject({ kind: "unknown", endpointId: "one" });
		expect(await sendOnOne()).toMatchObject({ kind: "unknown", endpointId: "one" });
		expect(executor.health()[0]?.state).toBe("cooldown");
		const evidence = await executor.read({
			method: "eth_getTransactionReceipt",
			params: [HASH],
			routing: { chainId: 1, excludeEndpointIds: ["two"] },
			control: control(),
		});
		expect(evidence).toMatchObject({ endpointId: "one", value: null });
		expect(clock.now()).toBe(0);
		// A targeted probe answer does not close the breaker; recovery goes through half-open.
		expect(executor.health()[0]?.state).toBe("cooldown");
	});

	it("caller abort before send invocation keeps endpoint healthy", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(result(body.id, "0x1"));
		});
		const pending = send(async () => controller.abort());
		await expect(pending).rejects.toMatchObject({
			details: { stage: "broadcast", reason: "caller" },
		});
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("wrong-chain selection fails before exposure or wire send", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(result(body.id, "0x2"));
		});
		const beforeInvoke = vi.fn().mockResolvedValue(undefined);
		await expect(send(beforeInvoke)).rejects.toMatchObject({
			details: { possibleExposure: false },
		});
		expect(beforeInvoke).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(executor.health().map((item) => item.state)).toEqual(["quarantined", "quarantined"]);
	});

	it("caller abort during a read does not cool the endpoint", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return body.method === "eth_chainId"
				? Promise.resolve(result(body.id, "0x1"))
				: new Promise(() => {});
		});
		const pending = executor.read({
			method: "eth_getBalance",
			params: [ADDRESS],
			routing: { chainId: 1 },
			control: control(),
		});
		const rejected = expect(pending).rejects.toMatchObject({
			details: { stage: "preparation", reason: "caller" },
		});
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		controller.abort();
		await rejected;
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("caller abort after send invocation remains unknown without endpoint penalty", async () => {
		let rawStarted = false;
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(result(body.id, "0x1"));
			rawStarted = true;
			return new Promise(() => {});
		});
		const pending = send();
		for (let turn = 0; turn < 20 && !rawStarted; turn++) await Promise.resolve();
		expect(rawStarted).toBe(true);
		controller.abort();
		expect(await pending).toMatchObject({ kind: "unknown" });
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("deadline during a read does not cool the endpoint", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return body.method === "eth_chainId"
				? Promise.resolve(result(body.id, "0x1"))
				: new Promise(() => {});
		});
		const pending = executor.read({
			method: "eth_getBalance",
			params: [ADDRESS],
			routing: { chainId: 1 },
			control: control(50),
		});
		const rejected = expect(pending).rejects.toBeInstanceOf(DeadlineExceededError);
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		clock.advance(50);
		await rejected;
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it.each([Infinity, -Infinity, Number.NaN])(
		"rejects non-finite deadline %s before any timer or network call",
		async (deadlineMs) => {
			const pending = executor.read({
				method: "eth_getBalance",
				params: [ADDRESS],
				routing: { chainId: 1 },
				control: { signal: controller.signal, deadlineMs },
			});
			await expect(pending).rejects.toMatchObject({
				details: { field: "control.deadlineMs", reason: "invalid" },
			});
			expect(clock.pendingSleeps()).toBe(0);
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);
});

describe("provider rejection aliases", () => {
	it.each([
		["nonce_too_low", "nonce-too-low"],
		["FEE_TOO_LOW", "replacement-underpriced"],
	])("classifies %s as %s", (message, code) => {
		expect(rejectionOf(new RpcResponseError(-32000, message))).toMatchObject({ code });
	});

	it("treats Erigon FEE_TOO_LOW as replacement underpriced for a replacement", () => {
		expect(
			rejectionOf(new RpcResponseError(-32000, "FEE_TOO_LOW"), { replacement: true }),
		).toMatchObject({ code: "replacement-underpriced" });
	});
});
