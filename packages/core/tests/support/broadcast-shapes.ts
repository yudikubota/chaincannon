import type { InternalSignedAttempt } from "../../src/lifecycle-types.js";

export const SHAPE_ADDRESS = `0x${"1".repeat(40)}` as const;
export const SHAPE_HASH = `0x${"a".repeat(64)}` as const;
const OTHER = `0x${"b".repeat(64)}` as const;

export function shapeAttempt(attemptIndex: number): InternalSignedAttempt {
	return {
		hash: SHAPE_HASH,
		serialized: "0x1234",
		transaction: {
			chainId: 1,
			address: SHAPE_ADDRESS,
			nonce: 0,
			to: SHAPE_ADDRESS,
			value: 0n,
			data: "0x",
			gas: 21_000n,
			fees: { type: "legacy", gasPrice: 1n },
		},
		createdAtMs: 0,
		attemptIndex,
	};
}

export type ShapeResponder = (id: number) => unknown;

export interface ShapeReply {
	readonly status: number;
	readonly headers: Headers;
	readonly body: null;
	readonly json: () => Promise<unknown>;
}

export function shapeReply(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): ShapeReply {
	return { status, headers: new Headers(headers), body: null, json: async () => body };
}

const rpcError =
	(code: number, message: string, status = 200): ShapeResponder =>
	(id) =>
		shapeReply(status, { jsonrpc: "2.0", id, error: { code, message } });

const unparsable =
	(status: number): ShapeResponder =>
	(): ShapeReply => ({
		status,
		headers: new Headers(),
		body: null,
		json: async () => {
			throw new SyntaxError("x");
		},
	});

/** Every broadcast response shape the outcome rules distinguish; docs/design/reliability.md §3. */
export const BROADCAST_SHAPES: ReadonlyArray<readonly [string, ShapeResponder]> = [
	["matching hash", (id) => shapeReply(200, { jsonrpc: "2.0", id, result: SHAPE_HASH })],
	["different hash", (id) => shapeReply(200, { jsonrpc: "2.0", id, result: OTHER })],
	["already known", rpcError(-32000, "already known")],
	["nonce too low", rpcError(-32000, "nonce too low")],
	["nonce too high", rpcError(-32000, "nonce too high")],
	["replacement underpriced", rpcError(-32000, "replacement transaction underpriced")],
	["fee too low", rpcError(-32000, "FEE_TOO_LOW")],
	["gas underpriced", rpcError(-32000, "transaction underpriced")],
	["insufficient funds", rpcError(-32000, "insufficient funds for gas * price + value")],
	["intrinsic gas", rpcError(-32000, "intrinsic gas too low")],
	["unsupported method", rpcError(-32601, "method not found")],
	["internal error", rpcError(-32603, "internal error")],
	["revert in -32603", rpcError(-32603, "execution reverted")],
	["nonce too low on HTTP 500", rpcError(-32000, "nonce too low", 500)],
	["rate limit message", rpcError(-32005, "call rate limit exhausted, retry in 10m0s")],
	["HTTP 429", () => shapeReply(429, "", { "retry-after": "2" })],
	["HTTP 503", () => shapeReply(503, "<html>down</html>")],
	["HTML 502", unparsable(502)],
	["malformed body", unparsable(200)],
	["wrong envelope", () => shapeReply(200, { jsonrpc: "2.0", id: -1, result: SHAPE_HASH })],
	[
		"connection reset",
		() => {
			throw new TypeError("fetch failed");
		},
	],
];
