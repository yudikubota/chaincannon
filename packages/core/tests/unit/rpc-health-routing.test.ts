import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { SmoothWeightedRoundRobin } from "../../src/defaults/rpc-selector.js";
import type { RpcHealthEvent } from "../../src/interfaces/rpc-health.js";
import type { InternalSignedAttempt } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { createHealthBook } from "../support/health-fixtures.js";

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

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
	return { status, headers: new Headers(headers), body: null, json: async () => body };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 100; index++) await Promise.resolve();
}

describe("smooth weighted round-robin", () => {
	it("splits 1000 picks in proportion to weight", () => {
		const wrr = new SmoothWeightedRoundRobin();
		const weights: Record<string, number> = { a: 1, b: 0.5, c: 0.25 };
		const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
		for (let pick = 0; pick < 1_000; pick++) {
			const id = wrr.pick(
				"light",
				["a", "b", "c"],
				(item) => item,
				(item) => weights[item] ?? 0,
			);
			counts[id] = (counts[id] ?? 0) + 1;
		}
		expect(counts.a).toBeGreaterThanOrEqual(571);
		expect(counts.a).toBeLessThanOrEqual(572);
		expect(counts.b).toBeGreaterThanOrEqual(285);
		expect(counts.b).toBeLessThanOrEqual(286);
		expect(counts.c).toBeGreaterThanOrEqual(142);
		expect(counts.c).toBeLessThanOrEqual(143);
	});

	it("interleaves rather than bursting on the heaviest candidate", () => {
		const wrr = new SmoothWeightedRoundRobin();
		const weights: Record<string, number> = { a: 5, b: 1, c: 1 };
		const order = Array.from({ length: 7 }, () =>
			wrr.pick(
				"send",
				["a", "b", "c"],
				(item) => item,
				(item) => weights[item] ?? 0,
			),
		);
		expect(order).toEqual(["a", "a", "b", "a", "c", "a", "a"]);
	});

	it("shifts weight away from a slower endpoint once both have latency samples", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["fast", "slow"]);
		for (let sample = 0; sample < 5; sample++) {
			for (const [id, ms] of [
				["fast", 100],
				["slow", 800],
			] as const) {
				const token = book.begin(id, "send", false);
				clock.advance(ms);
				book.report(token, { kind: "good" });
			}
		}
		expect(book.weight("fast", "send")).toBe(1);
		expect(book.weight("slow", "send")).toBeCloseTo((450 / 800) ** 2, 1);
	});
});

describe("DefaultRpcExecutor capability-scoped health", () => {
	let clock: FakeClock;
	let fetchMock: ReturnType<typeof vi.fn>;
	let events: RpcHealthEvent[];
	let executor: DefaultRpcExecutor;

	beforeEach(() => {
		clock = new FakeClock();
		events = [];
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		executor = new DefaultRpcExecutor({
			clock,
			endpoints: [
				{ endpointId: "limited", url: "https://limited.example/SECRET" },
				{ endpointId: "ok", url: "https://ok.example/SECRET" },
			],
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 3,
			onHealthEvent: (event) => events.push(event),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const control = () => ({
		signal: new AbortController().signal,
		deadlineMs: clock.now() + 10_000,
	});
	const send = (excludeEndpointIds: string[] = []) =>
		executor.send({
			attempt,
			routing: { chainId: 1, wallet: ADDRESS, excludeEndpointIds },
			control: control(),
			beforeInvoke: async () => {},
		});
	const read = (
		method: "eth_gasPrice" | "eth_getBlockReceipts",
		excludeEndpointIds: string[] = [],
	) =>
		executor.read({
			method,
			params: (method === "eth_gasPrice" ? [] : [1]) as never,
			routing: { chainId: 1, excludeEndpointIds },
			control: control(),
		});

	it("a send 429 parks only the send cell: reads keep using that endpoint", async () => {
		fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_sendRawTransaction" && url.includes("limited"))
				return reply(429, "", { "retry-after": "5" });
			const result =
				body.method === "eth_chainId" ? "0x1" : body.method === "eth_gasPrice" ? "0x5" : HASH;
			return reply(200, { jsonrpc: "2.0", id: body.id, result });
		});
		expect(await send(["ok"])).toMatchObject({ kind: "unknown", endpointId: "limited" });
		const limited = executor.health().find((item) => item.endpointId === "limited");
		expect(limited).toMatchObject({ state: "eligible", failures: 0 });
		expect(limited?.cells?.send?.limitedUntilMs).toBe(5_000);
		expect((await read("eth_gasPrice", ["ok"])).endpointId).toBe("limited");
		expect(await send()).toMatchObject({ kind: "accepted", endpointId: "ok" });
		expect(clock.now()).toBe(0);
		expect(events).toEqual([
			expect.objectContaining({ endpointId: "limited", transition: "cell-limited", cell: "send" }),
			expect.objectContaining({ endpointId: "limited", transition: "pin-moved" }),
		]);
	});

	it("fails a heavy read fast instead of waiting for a cooling endpoint", async () => {
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId")
				return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
			return reply(429, "");
		});
		const pending = read("eth_getBlockReceipts");
		await expect(pending).rejects.toMatchObject({ details: { method: "eth_getBlockReceipts" } });
		expect(clock.pendingSleeps()).toBe(0);
		expect(clock.now()).toBe(0);
		const light = read("eth_gasPrice");
		light.catch(() => {});
		await settle();
		// A light read on the same rate-limited pool waits for the pause instead.
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(30_000);
		await expect(light).rejects.toBeDefined();
	});

	it("probes a half-open endpoint with a light read before it carries a send again", async () => {
		let sendsToLimited = 0;
		fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_sendRawTransaction" && url.includes("limited")) {
				sendsToLimited++;
				if (sendsToLimited <= 2) throw new TypeError("fetch failed");
			}
			return reply(200, {
				jsonrpc: "2.0",
				id: body.id,
				result: body.method === "eth_chainId" ? "0x1" : HASH,
			});
		});
		executor = new DefaultRpcExecutor({
			clock,
			endpoints: [{ endpointId: "limited", url: "https://limited.example/SECRET" }],
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 3,
			onHealthEvent: (event) => events.push(event),
		});
		await send();
		await send();
		expect(executor.health()[0]).toMatchObject({ breaker: "open", state: "cooldown" });
		clock.advance(2_000);
		const evidence = await send();
		expect(evidence).toMatchObject({ kind: "accepted" });
		const methods = fetchMock.mock.calls
			.filter(([url]) => String(url).includes("limited"))
			.map(([, init]) => JSON.parse((init as RequestInit).body as string).method);
		const afterOpen = methods.slice(methods.lastIndexOf("eth_sendRawTransaction") - 2);
		expect(afterOpen).toEqual(["eth_chainId", "eth_chainId", "eth_sendRawTransaction"]);
		await settle();
		// The successful selection also schedules the third probe, which closes the breaker.
		expect(events.map((event) => event.transition)).toEqual([
			"breaker-open",
			"breaker-half-open",
			"breaker-closed",
		]);
		expect(executor.health()[0]).toMatchObject({ breaker: "closed" });
	});
});
