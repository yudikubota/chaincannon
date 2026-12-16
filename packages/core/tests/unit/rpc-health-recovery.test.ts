import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import type { RpcHealthEvent } from "../../src/interfaces/rpc-health.js";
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

type Reply = { status: number; headers: Headers; body: null; json: () => Promise<unknown> };
type Responder = (method: string, id: number, url: string, init: RequestInit) => unknown;

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Reply {
	return { status, headers: new Headers(headers), body: null, json: async () => body };
}
const result = (id: number, value: unknown) => reply(200, { jsonrpc: "2.0", id, result: value });
const rpcError = (id: number, code: number, message: string) =>
	reply(200, { jsonrpc: "2.0", id, error: { code, message } });

function hang(init: RequestInit): Promise<never> {
	return new Promise((_resolve, reject) => {
		init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
	});
}

async function settle(): Promise<void> {
	for (let index = 0; index < 200; index++) await Promise.resolve();
}

describe("provider-health recovery", () => {
	let clock: FakeClock;
	let events: RpcHealthEvent[];
	let calls: Array<{ method: string; url: string }>;
	let respond: Responder;

	beforeEach(() => {
		clock = new FakeClock();
		events = [];
		calls = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit) => {
				const body = JSON.parse(init.body as string);
				calls.push({ method: body.method, url });
				return respond(body.method, body.id, url, init);
			}),
		);
	});
	afterEach(() => vi.unstubAllGlobals());

	function executor(ids: readonly string[], requestTimeoutMs = 60_000): DefaultRpcExecutor {
		return new DefaultRpcExecutor({
			clock,
			endpoints: ids.map((id) => ({ endpointId: id, url: `https://${id}.example/SECRET` })),
			requestTimeoutMs,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 1,
			onHealthEvent: (event) => events.push(event),
		});
	}
	const control = (ms = 10_000) => ({
		signal: new AbortController().signal,
		deadlineMs: clock.now() + ms,
	});
	const send = (target: DefaultRpcExecutor, excludeEndpointIds: string[] = []) =>
		target.send({
			attempt,
			routing: { chainId: 1, wallet: ADDRESS, excludeEndpointIds },
			control: control(),
			beforeInvoke: async () => {},
		});
	const read = (
		target: DefaultRpcExecutor,
		method: "eth_gasPrice" | "eth_getBlockReceipts",
		excludeEndpointIds: string[] = [],
	) =>
		target.read({
			method,
			params: (method === "eth_gasPrice" ? [] : [1]) as never,
			routing: { chainId: 1, excludeEndpointIds },
			control: control(),
		});
	const chainIdCalls = (host: string) =>
		calls.filter((call) => call.method === "eth_chainId" && call.url.includes(host)).length;

	/** Opens the only endpoint's breaker with two failed sends, then waits out the 2 s window. */
	async function halfOpenSingle(probe: Responder): Promise<DefaultRpcExecutor> {
		let down = true;
		respond = (method, id, url, init) => {
			if (method === "eth_chainId" && down) return result(id, "0x1");
			if (method === "eth_chainId") return probe(method, id, url, init);
			if (down) throw new TypeError("fetch failed");
			return result(id, HASH);
		};
		const target = executor(["only"]);
		await send(target);
		await send(target);
		expect(target.health()[0]?.breaker).toBe("open");
		clock.advance(2_000);
		down = false;
		calls = [];
		return target;
	}

	/** Steps a fake clock through `durationMs` in 10 ms ticks, letting promise chains run. */
	async function run(durationMs: number): Promise<void> {
		for (let elapsed = 0; elapsed < durationMs; elapsed += 10) {
			await settle();
			clock.advance(10);
		}
		await settle();
	}

	describe("synthetic half-open probe", () => {
		it("does not hot-loop when the probe is rate limited", async () => {
			const target = await halfOpenSingle(() => reply(429, "", { "retry-after": "1" }));
			const pending = send(target);
			pending.catch(() => {});
			await run(10_000);
			await expect(pending).rejects.toBeDefined();
			// Light-cell pauses of 1 s, 2 s, 4 s: one probe per pause, never back-to-back.
			expect(chainIdCalls("only")).toBeGreaterThanOrEqual(3);
			expect(chainIdCalls("only")).toBeLessThanOrEqual(5);
		});

		it("does not hot-loop when the probe answers -32603", async () => {
			const target = await halfOpenSingle((_method, id) => rpcError(id, -32603, "internal error"));
			const pending = send(target);
			pending.catch(() => {});
			await run(10_000);
			await expect(pending).rejects.toBeDefined();
			// One probe per 1 s transient back-off.
			expect(chainIdCalls("only")).toBeGreaterThanOrEqual(8);
			expect(chainIdCalls("only")).toBeLessThanOrEqual(11);
			expect(target.health()[0]?.breaker).toBe("half-open");
		});

		it("counts a probe that reports another chain as a failure", async () => {
			const target = await halfOpenSingle((_method, id) => result(id, "0x2"));
			await expect(send(target)).rejects.toBeDefined();
			expect(chainIdCalls("only")).toBe(1);
			expect(target.health()[0]).toMatchObject({ state: "quarantined", breaker: "open" });
		});

		it("re-qualifies sends after two successful probes", async () => {
			const target = await halfOpenSingle((_method, id) => result(id, "0x1"));
			await expect(send(target)).resolves.toMatchObject({ kind: "accepted" });
			await settle();
			expect(chainIdCalls("only")).toBe(3);
			expect(target.health()[0]?.breaker).toBe("closed");
		});
	});

	describe("background probes", () => {
		let down: boolean;
		let probeReply: Responder;

		/** Opens endpoint `a` with two failed reads while `b` stays healthy. */
		async function halfOpenA(): Promise<DefaultRpcExecutor> {
			down = true;
			probeReply = (_method, id) => result(id, "0x1");
			respond = (method, id, url, init) => {
				const onA = url.includes("://a.");
				if (method === "eth_chainId" && onA && !down) return probeReply(method, id, url, init);
				if (method === "eth_chainId") return result(id, "0x1");
				if (onA && down) throw new TypeError("fetch failed");
				return result(id, method === "eth_gasPrice" ? "0x5" : HASH);
			};
			const target = executor(["a", "b"]);
			await expect(read(target, "eth_gasPrice", ["b"])).rejects.toBeDefined();
			await expect(read(target, "eth_gasPrice", ["b"])).rejects.toBeDefined();
			expect(target.health()[0]?.breaker).toBe("open");
			clock.advance(2_000);
			down = false;
			calls = [];
			return target;
		}

		it("close a half-open endpoint without any read traffic to it", async () => {
			const target = await halfOpenA();
			for (let index = 0; index < 3; index++) {
				await read(target, "eth_gasPrice", ["a"]);
				await settle();
			}
			expect(chainIdCalls("://a.")).toBe(3);
			expect(calls.filter((call) => call.url.includes("://a.")).length).toBe(3);
			expect(target.health()[0]?.breaker).toBe("closed");
			expect(events.map((event) => event.transition)).toContain("breaker-closed");
		});

		it("run one at a time and honour the light-cell pause", async () => {
			const target = await halfOpenA();
			probeReply = () => reply(429, "", { "retry-after": "1" });
			for (let index = 0; index < 50; index++) await read(target, "eth_gasPrice", ["a"]);
			await settle();
			expect(chainIdCalls("://a.")).toBe(1);
			clock.advance(999);
			await read(target, "eth_gasPrice", ["a"]);
			await settle();
			expect(chainIdCalls("://a.")).toBe(1);
			clock.advance(1);
			await read(target, "eth_gasPrice", ["a"]);
			await settle();
			expect(chainIdCalls("://a.")).toBe(2);
		});
	});

	describe("slow heavy reads", () => {
		it("pause only the heavy cell instead of counting toward the endpoint breaker", async () => {
			let resetSend = false;
			respond = (method, id, url, init) => {
				const onSlow = url.includes("://slow.");
				if (method === "eth_getBlockReceipts" && onSlow) return hang(init);
				if (method === "eth_sendRawTransaction" && onSlow && resetSend)
					throw new TypeError("fetch failed");
				return result(
					id,
					method === "eth_chainId" ? "0x1" : method === "eth_gasPrice" ? "0x5" : [],
				);
			};
			const target = new DefaultRpcExecutor({
				clock,
				endpoints: ["slow", "ok"].map((id) => ({ endpointId: id, url: `https://${id}.example/S` })),
				requestTimeoutMs: 60_000,
				cooldownMs: 30_000,
				maxCooldownMs: 300_000,
				readMaxAttempts: 2,
				onHealthEvent: (event) => events.push(event),
			});
			const pending = read(target, "eth_getBlockReceipts", ["ok"]);
			pending.catch(() => {});
			await settle();
			clock.advance(5_000);
			await expect(pending).rejects.toBeDefined();
			const health = target.health()[0];
			expect(health).toMatchObject({ breaker: "closed", failures: 0, state: "eligible" });
			expect(health?.cells?.heavy?.limitedUntilMs).toBe(clock.now() + 10_000);
			expect(health?.cells?.heavy?.srttMs).toBe(5_000);
			expect(events).toEqual([
				expect.objectContaining({ endpointId: "slow", transition: "cell-limited", cell: "heavy" }),
			]);
			// No endpoint park: light reads keep using the endpoint at once.
			await expect(read(target, "eth_gasPrice", ["ok"])).resolves.toMatchObject({
				endpointId: "slow",
			});
			// One hard failure after a slow heavy read is still only one: the breaker stays closed.
			resetSend = true;
			await expect(send(target, ["ok"])).resolves.toMatchObject({ kind: "unknown" });
			expect(target.health()[0]).toMatchObject({ breaker: "closed", failures: 1 });
		});
	});
});
