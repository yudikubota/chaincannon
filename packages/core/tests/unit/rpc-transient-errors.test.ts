import { describe, expect, it } from "vitest";
import { RpcResponseError } from "../../src/defaults/json-rpc-errors.js";
import { isTransientRpcError } from "../../src/defaults/rpc-executor-errors.js";

describe("isTransientRpcError", () => {
	it.each([
		["lagging gateway upstream", new RpcResponseError(1, "no available upstreams to process", 200)],
		["unknown block", new RpcResponseError(26, "Unknown block", 400)],
		["rate limit in a 429 body", new RpcResponseError(-32005, "rate limit exceeded", 429)],
		["rate limit code without status", new RpcResponseError(-32005, "limit exceeded")],
	])("retries on another endpoint for %s", (_name, error) => {
		expect(isTransientRpcError(error)).toBe(true);
	});

	it.each([
		["execution revert", new RpcResponseError(3, "execution reverted", 200)],
		["insufficient funds", new RpcResponseError(-32000, "insufficient funds for gas", 200)],
	])("does not retry %s", (_name, error) => {
		expect(isTransientRpcError(error)).toBe(false);
	});
});
