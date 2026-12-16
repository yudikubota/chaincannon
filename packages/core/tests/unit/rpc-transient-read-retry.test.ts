import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonRpcClient } from "../../src/defaults/json-rpc-transport.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import type { RpcEndpointState } from "../../src/defaults/rpc-executor-health.js";
import { isTransientReadFailure } from "../../src/defaults/rpc-executor-read.js";
import { selectionPool } from "../../src/defaults/rpc-executor-selection.js";
import { retryTransientRead } from "../../src/defaults/transaction-preparer-control.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import { FakeClock } from "../support/fake-clock.js";
import { createHealthBook } from "../support/health-fixtures.js";

function executorAnswering(errorFor: (method: string, call: number) => unknown, clock: FakeClock) {
	let calls = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as { id: number; method: string };
			const error = body.method === "eth_chainId" ? undefined : errorFor(body.method, calls++);
			const payload = error
				? { jsonrpc: "2.0", id: body.id, error }
				: { jsonrpc: "2.0", id: body.id, result: body.method === "eth_chainId" ? "0x1" : "0x5" };
			return { status: 200, headers: new Headers(), body: null, json: async () => payload };
		}),
	);
	return new DefaultRpcExecutor({
		clock,
		endpoints: [{ endpointId: "one", url: "https://one.example" }],
		requestTimeoutMs: 1_000,
		cooldownMs: 30_000,
		maxCooldownMs: 300_000,
		readMaxAttempts: 3,
	});
}

const control = (clock: FakeClock, ms = 30_000) => ({
	signal: new AbortController().signal,
	deadlineMs: clock.now() + ms,
});

async function settleSleeps(clock: FakeClock, stepMs: number, rounds: number): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		for (let tick = 0; tick < 50; tick++) await Promise.resolve();
		clock.advance(stepMs);
	}
}

describe("transient read failures", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("marks a gateway 'temporary internal error' as transient and a revert as terminal", async () => {
		const clock = new FakeClock();
		const busy = executorAnswering(
			() => ({ code: 19, message: "Temporary internal error" }),
			clock,
		);
		const busyError = await busy
			.read({
				method: "eth_gasPrice",
				params: [],
				routing: { chainId: 1 },
				control: control(clock),
			})
			.catch((error: unknown) => error);
		expect(busyError).toBeInstanceOf(RpcRequestError);
		expect(isTransientReadFailure(busyError)).toBe(true);
		vi.unstubAllGlobals();

		const reverting = executorAnswering(() => ({ code: 3, message: "execution reverted" }), clock);
		const revertError = await reverting
			.read({
				method: "eth_gasPrice",
				params: [],
				routing: { chainId: 1 },
				control: control(clock),
			})
			.catch((error: unknown) => error);
		expect(revertError).toBeInstanceOf(RpcRequestError);
		expect(isTransientReadFailure(revertError)).toBe(false);
	});

	it("retries transient reads with backoff until they succeed", async () => {
		const clock = new FakeClock();
		const rpc = executorAnswering(
			(_method, call) => (call < 6 ? { code: 19, message: "Temporary internal error" } : undefined),
			clock,
		);
		const opControl = control(clock);
		const pending = retryTransientRead(
			() =>
				rpc.read({
					method: "eth_gasPrice",
					params: [],
					routing: { chainId: 1 },
					control: opControl,
				}),
			{ control: opControl, clock, operationId: "op" },
		);
		await settleSleeps(clock, 1_000, 10);
		expect((await pending).value).toBe(5n);
	});

	it("gives up with the last transient failure when the deadline leaves no room to back off", async () => {
		const clock = new FakeClock();
		const rpc = executorAnswering(() => ({ code: 19, message: "Temporary internal error" }), clock);
		const opControl = control(clock, 100);
		const error = await retryTransientRead(
			() =>
				rpc.read({
					method: "eth_gasPrice",
					params: [],
					routing: { chainId: 1 },
					control: opControl,
				}),
			{ control: opControl, clock, operationId: "op" },
		).catch((caught: unknown) => caught);
		expect(isTransientReadFailure(error)).toBe(true);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("does not retry a terminal failure", async () => {
		const clock = new FakeClock();
		const work = vi.fn(async () => {
			throw new Error("terminal");
		});
		await expect(
			retryTransientRead(work, { control: control(clock), clock, operationId: "op" }),
		).rejects.toThrow("terminal");
		expect(work).toHaveBeenCalledTimes(1);
	});
});

describe("HealthBook breaker bursts", () => {
	it("counts failures of requests already in flight when the breaker opened once", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["one"]);
		const inFlight = Array.from({ length: 10 }, () => book.begin("one", "light", false));
		for (const token of inFlight) book.report(token, { kind: "hard", censored: false });
		expect(book.breaker("one")).toMatchObject({ state: "open", openCount: 1, openUntilMs: 2_000 });
	});

	it("still escalates a failure after the open window has expired", () => {
		const clock = new FakeClock();
		const { book } = createHealthBook(clock, ["one"]);
		for (let index = 0; index < 2; index++)
			book.report(book.begin("one", "light", false), { kind: "hard", censored: false });
		clock.advance(2_000);
		expect(book.availability("one", "light")).toEqual({ ok: true, probe: true });
		book.report(book.begin("one", "light", true), { kind: "hard", censored: false });
		expect(book.breaker("one")).toMatchObject({ state: "open", openUntilMs: 2_000 + 4_000 });
	});
});

describe("selectionPool", () => {
	const state = (endpointId: string): RpcEndpointState => ({
		config: { endpointId, url: `https://${endpointId}.example` },
		label: endpointId,
		client: {} as JsonRpcClient,
		quarantined: false,
		unsupportedMethods: new Set<string>(),
	});
	const eligible = (item: RpcEndpointState) => item.config.endpointId !== "cooling";

	it("lets a broadcast retry reuse the excluded endpoint while every alternative cools down", () => {
		const failed = state("failed");
		const cooling = state("cooling");
		expect(selectionPool([cooling], [failed, cooling], "eth_sendRawTransaction", eligible)).toEqual(
			[failed, cooling],
		);
	});

	it("keeps the exclusion when an alternative is eligible, and always for targeted reads", () => {
		const failed = state("failed");
		const ready = state("ready");
		const cooling = state("cooling");
		expect(selectionPool([ready], [failed, ready], "eth_sendRawTransaction", eligible)).toEqual([
			ready,
		]);
		expect(
			selectionPool([cooling], [failed, cooling], "eth_getTransactionReceipt", eligible),
		).toEqual([cooling]);
	});
});
