import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcResponseError, RpcTimeoutError } from "../../src/defaults/json-rpc-errors.js";
import { JsonRpcClient } from "../../src/defaults/json-rpc-transport.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("public pipeline HTTP transport", () => {
	it("carries the HTTP status with a JSON-RPC error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const { id } = JSON.parse(init.body as string);
				return {
					status: 500,
					json: async () => ({ jsonrpc: "2.0", id, error: { code: 19, message: "backend error" } }),
				};
			}),
		);
		await expect(
			new JsonRpcClient("https://rpc.example").call("eth_chainId", []),
		).rejects.toMatchObject({ code: 19, httpStatus: 500 });
	});
	it("times out a non-2xx body which never completes after headers", async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ status: 502, json: () => new Promise(() => {}) })),
		);
		const client = new JsonRpcClient("https://rpc.example/SECRET", 10);
		const pending = expect(client.call("eth_chainId", [])).rejects.toBeInstanceOf(RpcTimeoutError);
		await vi.advanceTimersByTimeAsync(10);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});
	it("aborts a non-2xx body which never completes", async () => {
		const controller = new AbortController();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ status: 502, json: () => new Promise(() => {}) })),
		);
		const pending = expect(
			new JsonRpcClient("https://rpc.example").call("eth_chainId", [], controller.signal),
		).rejects.toBeInstanceOf(RpcResponseError);
		await Promise.resolve();
		controller.abort();
		await pending;
	});
	it("times out a body which never completes after headers", async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ status: 200, json: () => new Promise(() => {}) })),
		);
		const client = new JsonRpcClient("https://rpc.example/SECRET", 10);
		const pending = expect(client.call("eth_chainId", [])).rejects.toBeInstanceOf(RpcTimeoutError);
		await vi.advanceTimersByTimeAsync(10);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});
	it("does not invoke fetch with an already aborted control", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		const controller = new AbortController();
		controller.abort();
		await expect(
			new JsonRpcClient("https://rpc.example").call("eth_chainId", [], controller.signal),
		).rejects.toBeInstanceOf(RpcResponseError);
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("cancels an incomplete body and removes its abort listener", async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ status: 200, json: () => new Promise(() => {}) })),
		);
		const pending = expect(
			new JsonRpcClient("https://rpc.example").call("eth_chainId", [], controller.signal),
		).rejects.toBeInstanceOf(RpcResponseError);
		await Promise.resolve();
		controller.abort();
		await pending;
		expect(remove).toHaveBeenCalled();
	});
});
