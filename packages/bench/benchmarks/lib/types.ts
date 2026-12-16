import type {
	ChainCannonBenchConfig,
	PhaseConfig,
	RpcEndpointOptions,
	TransactionFactory,
} from "@chaincannon/bench";

// ─── Benchmark Profile (what to run) ───────────────────────────

export class BenchmarkConfigurationError extends Error {
	override readonly name = "BenchmarkConfigurationError";
}

export interface PluginEntry {
	/** Plugin import name (e.g., "consoleReporter", "adaptiveGas") */
	name: string;
	/** Serializable options passed to the plugin */
	options?: Record<string, unknown>;
}

export interface ChainConfig {
	name: string;
	chainId: number;
	rpcEndpoints: RpcEndpointOptions[];
}

export interface BenchmarkProfile {
	/** Unique identifier, kebab-case (e.g., "eth-transfer-staircase") */
	name: string;

	/** Human-readable description of what this benchmark measures */
	description: string;

	/** Bump when the profile logic changes (results with different versions aren't comparable) */
	version: string;

	/** Number of execution wallets to derive from the benchmark mnemonic */
	walletCount: number;

	/** Wei to fund each execution wallet from treasury */
	fundingPerWallet: bigint;

	/** ChainCannon phases defining the load pattern */
	phases: PhaseConfig[];

	/** Transaction factory — defines what each tx looks like */
	transaction: TransactionFactory;

	/** Plugins to load before the benchmark run */
	plugins?: PluginEntry[];

	/** Extra ChainCannon config overrides */
	cannonConfig?: Partial<
		Omit<ChainCannonBenchConfig, "chainId" | "rpcEndpoints" | "wallets" | "treasury">
	>;
}

// ─── Supported Chains ──────────────────────────────────────────
// Only chain metadata lives here. RPC URLs come from .env to avoid leaking API keys.
// Env format: RPC_BASE_SEPOLIA=url1,url2,url3

export interface ChainMeta {
	name: string;
	chainId: number;
	envKey: string;
	/** Real-money network: dimension runs require explicit opt-in. */
	mainnet?: boolean;
	/** Receipts expose an OP-stack `l1Fee` on top of gasUsed × effectiveGasPrice. */
	l1Fee?: boolean;
}

const CHAIN_META: Record<string, ChainMeta> = {
	"base-sepolia": {
		name: "base-sepolia",
		chainId: 84532,
		envKey: "RPC_BASE_SEPOLIA",
		l1Fee: true,
	},
	"arbitrum-sepolia": { name: "arbitrum-sepolia", chainId: 421614, envKey: "RPC_ARBITRUM_SEPOLIA" },
	"ethereum-sepolia": {
		name: "ethereum-sepolia",
		chainId: 11155111,
		envKey: "RPC_ETHEREUM_SEPOLIA",
	},
	"optimism-sepolia": {
		name: "optimism-sepolia",
		chainId: 11155420,
		envKey: "RPC_OPTIMISM_SEPOLIA",
		l1Fee: true,
	},
	"polygon-amoy": { name: "polygon-amoy", chainId: 80002, envKey: "RPC_POLYGON_AMOY" },
	base: { name: "base", chainId: 8453, envKey: "RPC_BASE", mainnet: true, l1Fee: true },
	"arbitrum-one": { name: "arbitrum-one", chainId: 42161, envKey: "RPC_ARBITRUM", mainnet: true },
	polygon: { name: "polygon", chainId: 137, envKey: "RPC_POLYGON", mainnet: true },
	"anvil-local": { name: "anvil-local", chainId: 31337, envKey: "RPC_ANVIL_LOCAL" },
};

/** Static metadata for a supported chain, or undefined when the name is unknown. */
export function chainMeta(chainName: string): ChainMeta | undefined {
	return CHAIN_META[chainName];
}

/**
 * Load chain config from environment. RPC URLs are read from env vars
 * (e.g., RPC_BASE_SEPOLIA=url1,url2) to keep API keys out of source code.
 */
export function loadChain(chainName: string): ChainConfig {
	const meta = CHAIN_META[chainName];
	if (!meta) {
		const available = Object.keys(CHAIN_META).join(", ");
		throw new BenchmarkConfigurationError(`Unknown chain: ${chainName}. Available: ${available}`);
	}

	const rpcRaw = process.env[meta.envKey];
	if (!rpcRaw) {
		throw new BenchmarkConfigurationError(
			`${meta.envKey} not set in .env. Add comma-separated RPC endpoints.`,
		);
	}

	const urls = rpcRaw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (urls.length === 0) {
		throw new BenchmarkConfigurationError(
			`${meta.envKey} is empty — at least one RPC URL is required`,
		);
	}

	const rpcEndpoints = urls.map((url, index) => ({
		endpointId: `${meta.name}-${index + 1}`,
		url,
	}));
	return { name: meta.name, chainId: meta.chainId, rpcEndpoints };
}

/** Get list of available chain names */
export function availableChains(): string[] {
	return Object.keys(CHAIN_META);
}

// ─── Benchmark Manifest (reproducibility record) ───────────────

export interface BenchmarkManifest {
	/** Profile identifier */
	profile: string;

	/** Profile version at time of run */
	profileVersion: string;

	/** ISO timestamp of this run */
	runId: string;

	/** Chain configuration used */
	chain: {
		name: string;
		chainId: number;
		/** Stable labels; credentials and URL paths are never persisted. */
		endpointIds: string[];
	};

	/** Serialized parameters */
	walletCount: number;
	fundingPerWallet: string;
	phases: PhaseConfig[];
	plugins: { name: string; options?: Record<string, unknown> }[];

	/** Execution metadata */
	startedAt: string;
	endedAt: string;
	durationSeconds: number;
	chaincannon: string;
	nodeVersion: string;

	/** Wallet identity (NOT the mnemonic — fingerprint only) */
	walletSeedFingerprint: string;
	treasuryAddress: string;
	executionWalletAddresses: string[];
}
