type JsonRpcResponse<T> = {
	jsonrpc: "2.0";
	id: number;
	result?: T;
	error?: { code: number; message: string };
};

async function rpcRequest<T>(rpcUrl: string, method: string, params: unknown[] = []): Promise<T> {
	const response = await fetch(rpcUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: Date.now(),
			method,
			params,
		}),
	});

	if (!response.ok) {
		throw new Error(`RPC ${method} failed with status ${response.status}`);
	}

	const json = (await response.json()) as JsonRpcResponse<T>;
	if (json.error) {
		throw new Error(`RPC ${method} failed: ${json.error.message}`);
	}

	return json.result as T;
}

export async function setAutomine(rpcUrl: string, enabled: boolean): Promise<void> {
	try {
		await rpcRequest(rpcUrl, "anvil_setAutomine", [enabled]);
		return;
	} catch {
		await rpcRequest(rpcUrl, "evm_setAutomine", [enabled]);
	}
}

export async function mineBlocks(rpcUrl: string, count = 1): Promise<void> {
	try {
		await rpcRequest(rpcUrl, "anvil_mine", [count]);
		return;
	} catch {
		for (let i = 0; i < count; i++) {
			await rpcRequest(rpcUrl, "evm_mine", []);
		}
	}
}
