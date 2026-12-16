import { describe, expect, it, vi } from "vitest";
import { FeeQuoteSource } from "../../src/defaults/fee-quote-source.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { DEFAULT_RPC_TIMEOUT_MS } from "../../src/defaults-constants.js";
import { DeadlineExceededError, OperationCancelledError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";

describe("FeeQuoteSource", () => {
	it("derives an EIP-1559 tip when real executor endpoints reject priority estimation", async () => {
		const clock = new FakeClock();
		const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
			const request = JSON.parse(String(init.body)) as { id: number; method: string };
			const result =
				request.method === "eth_chainId"
					? "0x1"
					: request.method === "eth_getBlockByNumber"
						? {
								number: "0x1",
								hash: `0x${"aa".repeat(32)}`,
								timestamp: "0x1",
								gasLimit: "0x100000",
								baseFeePerGas: "0x64",
								transactions: [],
							}
						: "0x65";
			return {
				status: 200,
				json: async () =>
					request.method === "eth_maxPriorityFeePerGas"
						? {
								jsonrpc: "2.0",
								id: request.id,
								error: { code: -32601, message: "Method not found" },
							}
						: { jsonrpc: "2.0", id: request.id, result },
			};
		});
		vi.stubGlobal("fetch", fetchMock);
		try {
			const rpc = new DefaultRpcExecutor({
				clock,
				endpoints: [{ endpointId: "one", url: "https://one.example" }],
				requestTimeoutMs: 1_000,
				cooldownMs: 100,
				maxCooldownMs: 400,
				readMaxAttempts: 3,
			});
			const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
			const wallet = { chainId: 1, address: `0x${"11".repeat(20)}` as const };
			const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
			const quote = await source.quote(wallet, control);
			expect(quote.fees).toEqual({
				type: "eip1559",
				maxFeePerGas: 201n,
				maxPriorityFeePerGas: 1n,
			});
			source.invalidate(wallet.chainId);
			expect((await source.quote(wallet, control)).fees).toEqual(quote.fees);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not cache a refresh invalidated while RPC is in flight", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
		const head = () =>
			rpc.enqueueRead("eth_getBlockByNumber", {
				value: {
					number: 100,
					hash: `0x${"aa".repeat(32)}`,
					timestampSeconds: 1,
					gasLimit: 30_000_000n,
					baseFeePerGas: 100n,
					transactions: [],
				},
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: clock.now(),
			});
		head();
		let resolveTip: (value: bigint) => void = () => undefined;
		let notifyStarted: () => void = () => undefined;
		const tipStarted = new Promise<void>((done) => {
			notifyStarted = done;
		});
		rpc.enqueueReadStep("eth_maxPriorityFeePerGas", async () => {
			notifyStarted();
			return {
				value: await new Promise<bigint>((done) => {
					resolveTip = done;
				}),
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: 0,
			};
		});
		const pending = source.quote(wallet, control);
		await tipStarted;
		source.invalidate(wallet.chainId);
		head();
		rpc.enqueueRead("eth_maxPriorityFeePerGas", {
			value: 9n,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
		resolveTip(5n);
		await pending;
		const fresh = await source.quote(wallet, control);
		expect(fresh.fees).toEqual({ type: "eip1559", maxFeePerGas: 209n, maxPriorityFeePerGas: 9n });
	});

	it("keeps the highest observed block and stales quotes only on a newer block with a base-fee jump", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
		const head = (number: number, hash: string, baseFeePerGas = 100n) =>
			rpc.enqueueRead("eth_getBlockByNumber", {
				value: {
					number,
					hash: hash as `0x${string}`,
					timestampSeconds: 1,
					gasLimit: 30_000_000n,
					baseFeePerGas,
					transactions: [],
				},
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: 0,
			});
		const tip = () =>
			rpc.enqueueRead("eth_maxPriorityFeePerGas", {
				value: 5n,
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: 0,
			});
		head(101, `0x${"aa".repeat(32)}`);
		tip();
		const first = await source.quote(wallet, control);
		head(100, `0x${"bb".repeat(32)}`);
		const older = await source.quote(wallet, control);
		expect(older.blockNumber).toBe(101);
		expect(source.isCurrent(wallet.chainId, first)).toBe(true);
		head(101, `0x${"cc".repeat(32)}`);
		const sameHeight = await source.quote(wallet, control);
		expect(sameHeight).toBe(first);
		expect(rpc.reads.filter((read) => read.method === "eth_maxPriorityFeePerGas")).toHaveLength(1);
		expect(source.isCurrent(wallet.chainId, first)).toBe(true);
		head(102, `0x${"dd".repeat(32)}`, 112n);
		expect(await source.quote(wallet, control)).toBe(first);
		expect(source.isCurrent(wallet.chainId, first)).toBe(true);
		head(103, `0x${"ee".repeat(32)}`, 113n);
		tip();
		await source.quote(wallet, control);
		expect(source.isCurrent(wallet.chainId, first)).toBe(false);
	});

	it("stales a legacy quote on any strictly newer block", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
		const wallet = { chainId: 56, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
		const read = { endpointId: "fake", endpointLabel: "fake", observedAtMs: 0 };
		const head = (number: number) =>
			rpc.enqueueRead("eth_getBlockByNumber", {
				...read,
				value: {
					number,
					hash: `0x${number.toString(16).padStart(64, "0")}`,
					timestampSeconds: 1,
					gasLimit: 30_000_000n,
					transactions: [],
				},
			});
		head(100);
		rpc.enqueueRead("eth_gasPrice", { ...read, value: 7n });
		const first = await source.quote(wallet, control);
		head(101);
		rpc.enqueueRead("eth_gasPrice", { ...read, value: 7n });
		expect(await source.quote(wallet, control)).not.toBe(first);
		expect(source.isCurrent(wallet.chainId, first)).toBe(false);
	});

	it("does not cancel a shared head fetch when its first caller aborts", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const firstSignal = new AbortController();
		let finishHead: () => void = () => undefined;
		let notifyStarted: () => void = () => undefined;
		const started = new Promise<void>((done) => {
			notifyStarted = done;
		});
		rpc.enqueueReadStep("eth_getBlockByNumber", async (input) => {
			expect(input.control.signal).not.toBe(firstSignal.signal);
			notifyStarted();
			await new Promise<void>((done) => {
				finishHead = done;
			});
			return {
				value: {
					number: 100,
					hash: `0x${"aa".repeat(32)}`,
					timestampSeconds: 1,
					gasLimit: 30_000_000n,
					baseFeePerGas: 100n,
					transactions: [],
				},
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: 0,
			};
		});
		rpc.enqueueRead("eth_maxPriorityFeePerGas", {
			value: 5n,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
		const first = source.quote(wallet, { signal: firstSignal.signal, deadlineMs: 30_000 });
		await started;
		const second = source.quote(wallet, {
			signal: new AbortController().signal,
			deadlineMs: 30_000,
		});
		firstSignal.abort();
		await expect(first).rejects.toBeInstanceOf(OperationCancelledError);
		finishHead();
		expect((await second).fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 205n,
			maxPriorityFeePerGas: 5n,
		});
		expect(rpc.reads.filter((read) => read.method === "eth_getBlockByNumber")).toHaveLength(1);
	});

	it("clears a hung shared head fetch at its internal deadline", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const source = new FeeQuoteSource({ clock, rpc, ttlMs: 2_000 });
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		rpc.enqueueReadStep("eth_getBlockByNumber", async () => new Promise<never>(() => undefined));
		const pending = source.quote(wallet, {
			signal: new AbortController().signal,
			deadlineMs: 30_000,
		});
		clock.advance(DEFAULT_RPC_TIMEOUT_MS);
		await expect(pending).rejects.toBeInstanceOf(DeadlineExceededError);
		expect(clock.pendingSleeps()).toBe(0);
		rpc.enqueueRead("eth_getBlockByNumber", {
			value: {
				number: 100,
				hash: `0x${"aa".repeat(32)}`,
				timestampSeconds: 1,
				gasLimit: 30_000_000n,
				baseFeePerGas: 100n,
				transactions: [],
			},
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: clock.now(),
		});
		rpc.enqueueRead("eth_maxPriorityFeePerGas", {
			value: 5n,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: clock.now(),
		});
		expect(
			(await source.quote(wallet, { signal: new AbortController().signal, deadlineMs: 60_000 }))
				.fees,
		).toEqual({ type: "eip1559", maxFeePerGas: 205n, maxPriorityFeePerGas: 5n });
	});
});
