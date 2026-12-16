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
	for (let index = 0; index < 300; index++) await Promise.resolve();
}

function build(clock: FakeClock, ids: readonly string[]): DefaultRpcExecutor {
	return new DefaultRpcExecutor({
		clock,
		endpoints: ids.map((id) => ({ endpointId: id, url: `https://${id}.example/SECRET` })),
		requestTimeoutMs: 15_000,
		cooldownMs: 30_000,
		maxCooldownMs: 300_000,
		readMaxAttempts: 3,
	});
}

describe("DefaultRpcExecutor read deadline shares", () => {
	let clock: FakeClock;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		clock = new FakeClock();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});
	afterEach(() => vi.unstubAllGlobals());

	function answerAfter(delayMs: number, init: RequestInit): Promise<ReturnType<typeof reply>> {
		const body = JSON.parse(init.body as string);
		const result = body.method === "eth_chainId" ? "0x1" : BLOCK;
		const done = reply(200, { jsonrpc: "2.0", id: body.id, result });
		if (body.method === "eth_chainId") return Promise.resolve(done);
		const signal = init.signal as AbortSignal;
		return clock.sleep({ durationMs: delayMs, signal }).then(() => done);
	}

	const read = (executor: DefaultRpcExecutor, deadlineMs = 15_000) =>
		executor.read({
			method: "eth_getBlockByNumber",
			params: [16],
			routing: { chainId: 1 },
			control: { signal: new AbortController().signal, deadlineMs },
		});

	it("lets a sole slow endpoint use the whole deadline", async () => {
		fetchMock.mockImplementation((_url: string, init: RequestInit) => answerAfter(6_000, init));
		const executor = build(clock, ["only"]);
		const pending = read(executor);
		await settle();
		clock.advance(6_000);
		const result = await pending;
		expect(result.endpointId).toBe("only");
		expect(executor.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("parks an endpoint briefly and counts a timeout when its share expires", async () => {
		fetchMock.mockImplementation((url: string, init: RequestInit) =>
			answerAfter(url.includes("slow") ? 60_000 : 0, init),
		);
		const executor = build(clock, ["slow", "ok"]);
		const pending = read(executor);
		await settle();
		clock.advance(7_500);
		const result = await pending;
		expect(result.endpointId).toBe("ok");
		const slow = executor.health().find((item) => item.endpointId === "slow");
		expect(slow).toMatchObject({ state: "cooldown", failures: 1, breaker: "closed" });
		expect((slow?.retryAtMs ?? 0) - clock.now()).toBeLessThanOrEqual(1_000);
	});

	it("does not hot-loop a transient chain check on a sole endpoint", async () => {
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			return reply(200, {
				jsonrpc: "2.0",
				id: body.id,
				error: { code: -32603, message: "internal error" },
			});
		});
		const executor = build(clock, ["only"]);
		const pending = read(executor, 5_000);
		pending.catch(() => {});
		await settle();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		clock.advance(1_000);
		await settle();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		clock.advance(5_000);
		await expect(pending).rejects.toBeDefined();
	});
});
