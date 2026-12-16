import type { RpcReadMethod, RpcReadMethods } from "../rpc-types.js";
import { RpcResponseError } from "./json-rpc-errors.js";

function hexNumber(value: unknown): number {
	if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value))
		throw new RpcResponseError(-1, "Invalid RPC quantity");
	const parsed = Number(BigInt(value));
	if (!Number.isSafeInteger(parsed))
		throw new RpcResponseError(-1, "RPC quantity exceeds safe integer range");
	return parsed;
}

function hexBigInt(value: unknown): bigint {
	if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value))
		throw new RpcResponseError(-1, "Invalid RPC quantity");
	return BigInt(value);
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new RpcResponseError(-1, "Invalid RPC object");
	return value as Record<string, unknown>;
}

function hash(value: unknown): `0x${string}` {
	if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value))
		throw new RpcResponseError(-1, "Invalid RPC hash");
	return value as `0x${string}`;
}

function address(value: unknown): `0x${string}` {
	if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value))
		throw new RpcResponseError(-1, "Invalid RPC address");
	return value as `0x${string}`;
}

function data(value: unknown): `0x${string}` {
	if (typeof value !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(value))
		throw new RpcResponseError(-1, "Invalid RPC input");
	return value as `0x${string}`;
}

export function rpcWireParams<M extends RpcReadMethod>(
	method: M,
	params: RpcReadMethods[M]["params"],
): unknown[] {
	if (method === "eth_getBalance") return [params[0], "latest"];
	if (method === "eth_getBlockByNumber" || method === "eth_getBlockReceipts") {
		const block = params[0] as number | "latest";
		const number = block === "latest" ? block : `0x${block.toString(16)}`;
		return method === "eth_getBlockByNumber" ? [number, false] : [number];
	}
	if (method === "eth_estimateGas") {
		const [intent, block] = params as RpcReadMethods["eth_estimateGas"]["params"];
		// Fee fields are omitted: nodes cap gas by balance / feeCap, so a low balance would fail estimation.
		const transaction = {
			from: intent.address,
			to: intent.to,
			value: `0x${intent.value.toString(16)}`,
			data: intent.data,
		};
		return [transaction, block === "latest" ? block : `0x${block.toString(16)}`];
	}
	return [...params];
}

export function rpcReadValue<M extends RpcReadMethod>(
	method: M,
	value: unknown,
): RpcReadMethods[M]["result"] {
	let parsed: unknown;
	switch (method) {
		case "eth_chainId":
		case "eth_getTransactionCount":
			parsed = hexNumber(value);
			break;
		case "eth_gasPrice":
		case "eth_maxPriorityFeePerGas":
		case "eth_getBalance":
		case "eth_estimateGas":
			parsed = hexBigInt(value);
			break;
		case "eth_getTransactionReceipt":
			parsed = value === null ? null : parseReceipt(value);
			break;
		case "eth_getTransactionByHash":
			parsed = value === null ? null : parseTransaction(value);
			break;
		case "eth_getBlockByNumber":
			parsed = value === null ? null : parseBlock(value);
			break;
		case "eth_getBlockReceipts":
			if (!Array.isArray(value)) throw new RpcResponseError(-1, "Invalid receipts array");
			parsed = value.map(parseReceipt);
			break;
	}
	return parsed as RpcReadMethods[M]["result"];
}

function parseReceipt(value: unknown): RpcReadMethods["eth_getTransactionReceipt"]["result"] {
	const item = record(value);
	const status = hexNumber(item.status);
	if (status !== 0 && status !== 1) throw new RpcResponseError(-1, "Invalid RPC receipt status");
	return {
		transactionHash: hash(item.transactionHash),
		blockNumber: hexNumber(item.blockNumber),
		blockHash: hash(item.blockHash),
		status,
		gasUsed: hexBigInt(item.gasUsed),
		effectiveGasPrice: hexBigInt(item.effectiveGasPrice),
	};
}

function parseTransaction(value: unknown): RpcReadMethods["eth_getTransactionByHash"]["result"] {
	const item = record(value);
	return {
		hash: hash(item.hash),
		chainId: hexNumber(item.chainId),
		from: address(item.from),
		nonce: hexNumber(item.nonce),
		to: address(item.to),
		input: data(item.input),
		value: hexBigInt(item.value),
		blockHash: item.blockHash === null ? null : hash(item.blockHash),
	};
}

function parseBlock(value: unknown): RpcReadMethods["eth_getBlockByNumber"]["result"] {
	const item = record(value);
	if (!Array.isArray(item.transactions))
		throw new RpcResponseError(-1, "Invalid block transactions");
	return {
		number: hexNumber(item.number),
		hash: hash(item.hash),
		timestampSeconds: hexNumber(item.timestamp),
		gasLimit: hexBigInt(item.gasLimit),
		baseFeePerGas:
			item.baseFeePerGas === undefined || item.baseFeePerGas === null
				? undefined
				: hexBigInt(item.baseFeePerGas),
		transactions: item.transactions.map(hash),
	};
}
