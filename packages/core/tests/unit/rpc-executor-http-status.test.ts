import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { FakeClock } from "../support/fake-clock.js";

const BLOCK = {
	number: "0x10",
	hash: `0x${"b".repeat(64)}`,
	timestamp: "0x1",
	gasLimit: "0x1",
	transactions: [],
};

function reply(status: number, body: unknown) {
	return { status, headers: new Headers(), body: null, json: async () => body };
}

describe("DefaultRpcExecutor JSON-RPC errors carried by non-2xx HTTP status", () => {
	let clock: FakeClock;
	let fetchMock: ReturnType<typeof vi.fn>;
	let executor: DefaultRpcExecutor;

	beforeEach(() => {
		clock = new FakeClock();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		executor = new DefaultRpcExecutor({
			clock,
			endpoints: [{ endpointId: "only", url: "https://only.example/SECRET" }],
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 3,
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const control = () => ({
		signal: new AbortController().signal,
		deadlineMs: clock.now() + 60_000,
	});

	it("retries HTTP 400 'Unknown block' on the only endpoint without cooling it", async () => {
		let failed = false;
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId")
				return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
			if (!failed) {
				failed = true;
				return reply(400, {
					jsonrpc: "2.0",
					id: body.id,
					error: { code: 26, message: "Unknown block" },
				});
			}
			return reply(200, { jsonrpc: "2.0", id: body.id, result: BLOCK });
		});
		const read = await executor.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(read.value?.number).toBe(16);
		expect(clock.now()).toBe(0);
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("does not cool the endpoint for an HTTP 500 carrying a JSON-RPC error", async () => {
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId")
				return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
			return reply(500, {
				jsonrpc: "2.0",
				id: body.id,
				error: { code: 19, message: "backend error" },
			});
		});
		await expect(
			executor.read({
				method: "eth_getBlockByNumber",
				params: [16],
				routing: { chainId: 1 },
				control: control(),
			}),
		).rejects.toMatchObject({ name: "RpcRequestError" });
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it.each([-1, -32000])(
		"retries JSON-RPC code %i on HTTP 500 without the cooldown",
		async (code) => {
			let reads = 0;
			fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
				const request = JSON.parse(init.body as string);
				if (request.method === "eth_chainId")
					return reply(200, { jsonrpc: "2.0", id: request.id, result: "0x1" });
				reads++;
				return reads === 1
					? reply(500, {
							jsonrpc: "2.0",
							id: request.id,
							error: { code, message: "provider failure" },
						})
					: reply(200, { jsonrpc: "2.0", id: request.id, result: BLOCK });
			});
			const read = await executor.read({
				method: "eth_getBlockByNumber",
				params: [16],
				routing: { chainId: 1 },
				control: control(),
			});
			expect(read.value?.number).toBe(16);
			expect(reads).toBe(2);
			expect(clock.now()).toBe(0);
			expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
		},
	);

	it("retries code 19 during chain verification without quarantining", async () => {
		let chainReads = 0;
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const request = JSON.parse(init.body as string);
			if (request.method === "eth_chainId") {
				chainReads++;
				return chainReads === 1
					? reply(500, {
							jsonrpc: "2.0",
							id: request.id,
							error: { code: 19, message: "backend error" },
						})
					: reply(200, { jsonrpc: "2.0", id: request.id, result: "0x1" });
			}
			return reply(200, { jsonrpc: "2.0", id: request.id, result: BLOCK });
		});
		const pending = executor.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: control(),
		});
		// The sole endpoint sits out a short cooldown after the transient chain check.
		for (let index = 0; index < 200; index++) await Promise.resolve();
		clock.advance(1_000);
		const read = await pending;
		expect(read.value?.number).toBe(16);
		expect(chainReads).toBe(2);
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
		expect(clock.now()).toBe(1_000);
	});

	it.each([413, 502])("counts an HTML HTTP %i body as a hard failure", async (status) => {
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId")
				return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
			return {
				status,
				headers: new Headers(),
				body: null,
				json: async () => {
					throw new SyntaxError("x");
				},
			};
		});
		const single = new DefaultRpcExecutor({
			clock,
			endpoints: [{ endpointId: "only", url: "https://only.example/SECRET" }],
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 1,
		});
		const pending = single.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(pending).rejects.toBeDefined();
		expect(single.health()[0]).toMatchObject({ state: "eligible", failures: 1 });
		const again = single.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: control(),
		});
		await expect(again).rejects.toBeDefined();
		expect(single.health()[0]).toMatchObject({ state: "cooldown", failures: 2 });
	});
});
