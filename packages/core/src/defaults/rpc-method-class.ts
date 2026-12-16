import type { RpcCellClass } from "../interfaces/rpc-health.js";

export const RPC_CELL_CLASSES: readonly RpcCellClass[] = ["light", "tx", "block", "heavy", "send"];

/** Read classes whose rate limit marks the endpoint as cooling in the legacy snapshot. */
export const PRIMARY_READ_CLASSES: readonly RpcCellClass[] = ["light", "tx", "block"];

/** Method-to-capability map; docs/design/provider-health.md §2. Unknown methods count as light. */
export function rpcMethodClass(method: string): RpcCellClass {
	switch (method) {
		case "eth_sendRawTransaction":
			return "send";
		case "eth_getTransactionReceipt":
		case "eth_getTransactionByHash":
			return "tx";
		case "eth_getBlockByNumber":
			return "block";
		case "eth_getBlockReceipts":
		case "eth_getLogs":
			return "heavy";
		default:
			return "light";
	}
}
