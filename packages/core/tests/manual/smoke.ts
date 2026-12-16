import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import type { PublicClient } from "viem";
import { createPublicClient, fallback, http } from "viem";
import type { WalletSigner } from "../../src/index.js";
import { ChainCannon, createEoaSigner } from "../../src/index.js";
import { parseSmokeConfig, SmokeConfigurationError } from "./smoke-config.js";
import type { NonceSnapshot, SmokeSummary } from "./smoke-run.js";
import { emptySmokeSummary, runSmoke } from "./smoke-run.js";

async function checkNetwork(
	clients: readonly PublicClient[],
	expectedChainId: number,
): Promise<void> {
	const chains = await Promise.all(clients.map((client) => client.getChainId()));
	if (chains.some((chainId) => chainId !== expectedChainId))
		throw new SmokeConfigurationError("CHAINCANNON_CHAIN_ID");
}

async function readWalletNonce(reader: PublicClient, wallet: WalletSigner): Promise<NonceSnapshot> {
	return {
		wallet: wallet.address,
		latest: await reader.getTransactionCount({ address: wallet.address, blockTag: "latest" }),
		pending: await reader.getTransactionCount({ address: wallet.address, blockTag: "pending" }),
	};
}

function readNonces(
	reader: PublicClient,
	wallets: readonly WalletSigner[],
): Promise<NonceSnapshot[]> {
	return Promise.all(wallets.map((wallet) => readWalletNonce(reader, wallet)));
}

/** Run pnpm smoke with exported CHAINCANNON_* variables (Node 20.3+).
 * On Node 20.6+, the launcher also loads an existing .env using --env-file. */
export async function smokeMain(
	env: Readonly<Record<string, string | undefined>> = process.env,
	write: (line: string) => void = (line) => console.log(line),
): Promise<number> {
	let summary: SmokeSummary = emptySmokeSummary();
	try {
		const config = parseSmokeConfig(env);
		const wallets = config.privateKeys.map(createEoaSigner);
		const rpcEndpoints = config.rpcUrls.map((url, index) => ({
			endpointId: `endpoint-${index + 1}`,
			url,
		}));
		const clients = config.rpcUrls.map((url) =>
			createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 0 }) }),
		);
		const reader = createPublicClient({
			transport: fallback(
				config.rpcUrls.map((url) => http(url, { timeout: 10_000, retryCount: 0 })),
			),
		});
		const session = new ChainCannon({ chainId: config.chainId, wallets, rpcEndpoints });
		summary = await runSmoke({
			session,
			wallets,
			txCount: config.txCount,
			endpointIds: rpcEndpoints.map((endpoint) => endpoint.endpointId),
			now: () => performance.now(),
			checkNetwork: () => checkNetwork(clients, config.chainId),
			readNonces: () => readNonces(reader, wallets),
		});
	} catch {
		write(JSON.stringify({ ...summary, code: "SMOKE_CONFIGURATION_INVALID" }));
		return 1;
	}
	write(JSON.stringify(summary));
	return summary.code === "SMOKE_OK" &&
		summary.failed === 0 &&
		summary.unknown === 0 &&
		summary.unresolvedAtClose === 0
		? 0
		: 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	void smokeMain().then(
		(code) => {
			process.exitCode = code;
		},
		() => {
			console.error(JSON.stringify({ code: "SMOKE_FAILED" }));
			process.exitCode = 1;
		},
	);
}
