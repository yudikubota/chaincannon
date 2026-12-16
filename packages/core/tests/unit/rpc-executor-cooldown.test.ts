import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { FakeClock } from "../support/fake-clock.js";

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
	return { status, headers: new Headers(headers), body: null, json: async () => body };
}

describe("DefaultRpcExecutor rate-limit cooldowns", () => {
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
				{ endpointId: "limited", url: "https://limited.example/SECRET" },
				{ endpointId: "ok", url: "https://ok.example/SECRET" },
			],
			requestTimeoutMs: 15_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 3,
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	function failLimited(respond: (id: number) => ReturnType<typeof reply>): void {
		fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (url.includes("limited") && body.method !== "eth_chainId") return respond(body.id);
			const result = body.method === "eth_chainId" ? "0x1" : "0x5";
			return reply(200, { jsonrpc: "2.0", id: body.id, result });
		});
	}

	async function readOnce() {
		return executor.read({
			method: "eth_gasPrice",
			params: [],
			routing: { chainId: 1 },
			control: { signal: new AbortController().signal, deadlineMs: clock.now() + 60_000 },
		});
	}

	const stateOf = () => executor.health().find((item) => item.endpointId === "limited");

	it("treats HTTP 503 as endpoint-down: two in a row open the breaker for 2 s", async () => {
		failLimited(() => reply(503, "<html>down</html>"));
		await readOnce();
		expect(stateOf()).toMatchObject({ state: "eligible", failures: 1 });
		for (let round = 0; round < 10 && stateOf()?.failures !== 2; round++) await readOnce();
		expect(stateOf()).toMatchObject({ state: "cooldown", failures: 2, breaker: "open" });
		clock.advance(1_999);
		expect(stateOf()?.state).toBe("cooldown");
		clock.advance(1);
		expect(stateOf()).toMatchObject({ state: "eligible", breaker: "half-open" });
	});

	it("floors a Retry-After of zero instead of retrying immediately", async () => {
		failLimited(() => reply(429, "", { "retry-after": "0" }));
		await readOnce();
		expect(stateOf()?.state).toBe("cooldown");
		clock.advance(250);
		expect(stateOf()?.state).toBe("eligible");
	});

	it("honours Retry-After on a 429 that carries a JSON-RPC body", async () => {
		failLimited((id) =>
			reply(
				429,
				{ jsonrpc: "2.0", id, error: { code: 429, message: "slow down" } },
				{ "retry-after": "5" },
			),
		);
		await readOnce();
		clock.advance(4_000);
		expect(stateOf()?.state).toBe("cooldown");
		clock.advance(1_000);
		expect(stateOf()?.state).toBe("eligible");
	});
});
