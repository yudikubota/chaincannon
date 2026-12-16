import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import type { InternalSignedAttempt } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";

const ADDRESS = `0x${"1".repeat(40)}` as const;
const HASH = `0x${"a".repeat(64)}` as const;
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

describe("DefaultRpcExecutor transient RPC responses", () => {
	let clock: FakeClock;
	let fetchMock: ReturnType<typeof vi.fn>;
	let executor: DefaultRpcExecutor;

	beforeEach(() => {
		clock = new FakeClock();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		executor = new DefaultRpcExecutor({
			clock,
			endpoints: [
				{ endpointId: "one", url: "https://one.example/SECRET" },
				{ endpointId: "two", url: "https://two.example/SECRET" },
			],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 2,
		});
	});

	afterEach(() => vi.unstubAllGlobals());

	function control() {
		return { signal: new AbortController().signal, deadlineMs: clock.now() + 1_000 };
	}

	it.each([
		[-32603, "internal error"],
		[-32000, "request timed out"],
		[-32000, "backend timeout"],
		[-32000, "server busy"],
		[-32000, "try again"],
	])("retries %i %s on another endpoint without cooling", async (code, message) => {
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId") return Promise.resolve(result(body.id, "0x1"));
			return Promise.resolve(
				url.includes("one") ? error(body.id, code, message) : result(body.id, "0x5"),
			);
		});
		const read = await executor.read({
			method: "eth_gasPrice",
			params: [],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(read).toMatchObject({ value: 5n, endpointId: "two" });
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
		expect(clock.now()).toBe(0);
	});

	it("retries a transient chain check without quarantining that endpoint", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (url.includes("one")) return Promise.resolve(error(body.id, -32603, "internal error"));
			return Promise.resolve(result(body.id, body.method === "eth_chainId" ? "0x1" : "0x5"));
		});
		const read = await executor.read({
			method: "eth_gasPrice",
			params: [],
			routing: { chainId: 1 },
			control: control(),
		});
		expect(read.endpointId).toBe("two");
		// A transient chain check parks the endpoint briefly but is neither a failure nor a quarantine.
		expect(executor.health()[0]).toMatchObject({ state: "cooldown", failures: 0 });
	});

	it.each(["tx with same nonce already exists", "unknown transaction"])(
		"does not accept an ambiguous message: %s",
		async (message) => {
			fetchMock.mockImplementation((_url: string, init: RequestInit) => {
				const body = JSON.parse(init.body as string);
				return Promise.resolve(
					body.method === "eth_chainId" ? result(body.id, "0x1") : error(body.id, -32000, message),
				);
			});
			const evidence = await executor.send({
				attempt,
				routing: { chainId: 1 },
				control: control(),
				beforeInvoke: async () => undefined,
			});
			expect(evidence).toMatchObject({ kind: "unknown" });
			expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
		},
	);

	it("treats initial FEE_TOO_LOW as a nonce conflict candidate", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return Promise.resolve(
				body.method === "eth_chainId"
					? result(body.id, "0x1")
					: error(body.id, -32000, "FEE_TOO_LOW"),
			);
		});
		const evidence = await executor.send({
			attempt,
			routing: { chainId: 1 },
			control: control(),
			beforeInvoke: async () => undefined,
		});
		expect(evidence).toMatchObject({
			kind: "rejected",
			rejection: { code: "replacement-underpriced" },
		});
	});
});
