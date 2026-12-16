import { afterEach, describe, expect, it, vi } from "vitest";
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

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
	return { status, headers: new Headers(headers), body: null, json: async () => body };
}

async function settle(): Promise<void> {
	for (let index = 0; index < 100; index++) await Promise.resolve();
}

describe("a throwing onHealthEvent listener", () => {
	afterEach(() => vi.unstubAllGlobals());

	function setup(clock: FakeClock) {
		const listener = vi.fn((_event: RpcHealthEvent) => {
			throw new Error("listener bug");
		});
		const executor = new DefaultRpcExecutor({
			clock,
			endpoints: [{ endpointId: "only", url: "https://only.example/SECRET" }],
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 1,
			onHealthEvent: listener,
		});
		const send = () =>
			executor.send({
				attempt,
				routing: { chainId: 1, wallet: ADDRESS },
				control: { signal: new AbortController().signal, deadlineMs: clock.now() + 10_000 },
				beforeInvoke: async () => {},
			});
		const read = () =>
			executor.read({
				method: "eth_gasPrice",
				params: [] as never,
				routing: { chainId: 1 },
				control: { signal: new AbortController().signal, deadlineMs: clock.now() + 10_000 },
			});
		return { listener, executor, send, read };
	}

	it("keeps rate-limited send evidence when the cell-limited event throws", async () => {
		const clock = new FakeClock();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const body = JSON.parse(init.body as string);
				if (body.method === "eth_chainId")
					return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
				return reply(429, "", { "retry-after": "2" });
			}),
		);
		const { listener, send } = setup(clock);
		await expect(send()).resolves.toMatchObject({ kind: "unknown", endpointId: "only" });
		expect(listener).toHaveBeenCalledWith(expect.objectContaining({ transition: "cell-limited" }));
	});

	it("keeps accepted evidence when the breaker moves while the send is in flight", async () => {
		const clock = new FakeClock();
		let finishSend: (value: unknown) => void = () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const body = JSON.parse(init.body as string);
				if (body.method === "eth_chainId")
					return reply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
				if (body.method === "eth_gasPrice") throw new TypeError("fetch failed");
				return new Promise((resolve) => {
					finishSend = () => resolve(reply(200, { jsonrpc: "2.0", id: body.id, result: HASH }));
				});
			}),
		);
		const { listener, executor, send, read } = setup(clock);
		const pending = send();
		await settle();
		await expect(read()).rejects.toBeDefined();
		await expect(read()).rejects.toBeDefined();
		expect(executor.health()[0]?.breaker).toBe("open");
		clock.advance(2_000);
		finishSend(undefined);
		await expect(pending).resolves.toMatchObject({ kind: "accepted", endpointId: "only" });
		expect(listener.mock.calls.map(([event]) => event.transition)).toEqual([
			"breaker-open",
			"breaker-half-open",
		]);
	});
});
