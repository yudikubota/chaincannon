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

async function settle(): Promise<void> {
	for (let index = 0; index < 200; index++) await Promise.resolve();
}

describe("DefaultRpcExecutor read failover budget", () => {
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
				{ endpointId: "hung", url: "https://hung.example/SECRET" },
				{ endpointId: "ok", url: "https://ok.example/SECRET" },
			],
			requestTimeoutMs: 15_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 3,
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	function answer(init: RequestInit): ReturnType<typeof reply> {
		const body = JSON.parse(init.body as string);
		const result = body.method === "eth_chainId" ? "0x1" : BLOCK;
		return reply(200, { jsonrpc: "2.0", id: body.id, result });
	}

	function hang(init: RequestInit): Promise<never> {
		return new Promise((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	}

	it("fails over to a healthy endpoint well before the whole read deadline", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) =>
			url.includes("hung") ? hang(init) : Promise.resolve(answer(init)),
		);
		const read = executor.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: { signal: new AbortController().signal, deadlineMs: 15_000 },
		});
		await settle();
		clock.advance(7_500);
		const result = await read;
		expect(result.endpointId).toBe("ok");
		expect(clock.now()).toBeLessThan(15_000);
	});

	it("cools an endpoint that answers HTTP 429 with a JSON-RPC error body and fails over", async () => {
		fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (url.includes("hung") && body.method !== "eth_chainId")
				return reply(429, {
					jsonrpc: "2.0",
					id: body.id,
					error: { code: 429, message: "rate limited" },
				});
			return answer(init);
		});
		const result = await executor.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: { signal: new AbortController().signal, deadlineMs: 15_000 },
		});
		expect(result.endpointId).toBe("ok");
		const state = () => executor.health().find((item) => item.endpointId === "hung")?.state;
		expect(state()).toBe("cooldown");
		// A rate limit clears quickly; it must not park the endpoint for the full failure cooldown.
		clock.advance(1_000);
		expect(state()).toBe("eligible");
	});
});
