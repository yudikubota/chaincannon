export interface SmokeConfig {
	readonly rpcUrls: readonly string[];
	readonly privateKeys: readonly string[];
	readonly chainId: number;
	readonly txCount: number;
}

export class SmokeConfigurationError extends Error {
	readonly code = "SMOKE_CONFIGURATION_INVALID";
	constructor(readonly field: string) {
		super(`Invalid smoke configuration: ${field}`);
		this.name = "SmokeConfigurationError";
	}
}

function list(value: string | undefined, field: string): string[] {
	const items = value?.split(",").map((item) => item.trim()) ?? [];
	if (items.length === 0 || items.some((item) => item.length === 0))
		throw new SmokeConfigurationError(field);
	return items;
}

function positive(value: string | undefined, field: string): number {
	if (!value || !/^\d+$/.test(value)) throw new SmokeConfigurationError(field);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new SmokeConfigurationError(field);
	return parsed;
}

export function parseSmokeConfig(env: Readonly<Record<string, string | undefined>>): SmokeConfig {
	const rpcUrls = list(env.CHAINCANNON_RPC_URLS, "CHAINCANNON_RPC_URLS");
	for (const value of rpcUrls) {
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			throw new SmokeConfigurationError("CHAINCANNON_RPC_URLS");
		}
		if (url.protocol !== "https:" && url.protocol !== "http:")
			throw new SmokeConfigurationError("CHAINCANNON_RPC_URLS");
	}
	const chainId = positive(env.CHAINCANNON_CHAIN_ID, "CHAINCANNON_CHAIN_ID");
	if (chainId === 1 && env.CHAINCANNON_ALLOW_MAINNET !== "1")
		throw new SmokeConfigurationError("CHAINCANNON_ALLOW_MAINNET");
	return {
		rpcUrls,
		privateKeys: list(env.CHAINCANNON_PRIVATE_KEYS, "CHAINCANNON_PRIVATE_KEYS"),
		chainId,
		txCount: positive(env.CHAINCANNON_TX_COUNT ?? "20", "CHAINCANNON_TX_COUNT"),
	};
}
