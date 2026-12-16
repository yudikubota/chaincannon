import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AdvancedChainCannon, type AdvancedChainCannonConfig } from "../../src/advanced.js";
import {
	ChainCannon,
	type ChainCannonConfig,
	createEoaSigner,
	type WalletSigner,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
const TEST_BALANCE = 10n ** 21n;

export class E2EFailureError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "E2EFailureError";
	}
}

export function cannonConfig(
	urls: string | readonly string[],
	wallets: readonly WalletSigner[],
	overrides: Partial<ChainCannonConfig> = {},
): ChainCannonConfig {
	return {
		chainId: 31337,
		wallets,
		rpcEndpoints: (typeof urls === "string" ? [urls] : urls).map((url, index) => ({
			endpointId: `rpc-${index}`,
			url,
		})),
		confirmationPollIntervalMs: 50,
		trackingTimeoutMs: 20_000,
		waitTimeoutMs: 20_000,
		rpcTimeoutMs: 1_000,
		...overrides,
	};
}

export function createCannon(
	urls: string | readonly string[],
	wallets: readonly WalletSigner[],
	overrides: Partial<ChainCannonConfig> = {},
): ChainCannon {
	return new ChainCannon(cannonConfig(urls, wallets, overrides));
}

export function createAdvancedCannon(
	urls: string | readonly string[],
	wallets: readonly WalletSigner[],
	overrides: Partial<AdvancedChainCannonConfig> = {},
): AdvancedChainCannon {
	return new AdvancedChainCannon({ ...cannonConfig(urls, wallets), ...overrides });
}

export interface AnvilNode {
	url: string;
	stop(): Promise<void>;
}

async function freePort(): Promise<number> {
	const server = createServer();
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string")
				return reject(new E2EFailureError("No TCP port"));
			server.close(() => resolve(address.port));
		});
	});
}

export async function rpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
	if (new URL(url).hostname !== "127.0.0.1") throw new E2EFailureError("E2E RPC must be local");
	const response = await fetch(url, {
		signal: AbortSignal.timeout(5_000),
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const body = (await response.json()) as { result?: T; error?: { message: string } };
	if (!response.ok || body.error || body.result === undefined) {
		throw new E2EFailureError(
			body.error?.message ?? `RPC ${method} returned HTTP ${response.status}`,
		);
	}
	return body.result;
}

export async function until(
	check: () => Promise<boolean> | boolean,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new E2EFailureError(`Condition did not hold within ${timeoutMs} ms`);
}

export async function startAnvil(
	mining: "auto" | "interval" | "none" = "interval",
): Promise<AnvilNode> {
	const port = await freePort();
	const args = ["--host", "127.0.0.1", "--port", String(port), "--silent"];
	if (mining === "interval") args.push("--block-time", "1");
	if (mining === "none") args.push("--no-mining");
	const child = spawn("anvil", args, { stdio: "ignore" });
	let spawnError: Error | undefined;
	child.once("error", (error) => {
		spawnError = error;
	});
	const url = `http://127.0.0.1:${port}`;
	try {
		await until(async () => {
			if (spawnError) throw new E2EFailureError("Anvil executable failed to start");
			if (child.exitCode !== null || child.signalCode !== null)
				throw new E2EFailureError(`Anvil exited with ${child.exitCode ?? child.signalCode}`);
			try {
				await rpc<string>(url, "eth_blockNumber");
				return true;
			} catch {
				return false;
			}
		}, 5_000);
	} catch (error) {
		child.kill("SIGTERM");
		throw error;
	}
	return {
		url,
		stop: async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			await new Promise<void>((resolve) => {
				child.once("exit", () => resolve());
				child.kill("SIGTERM");
			});
		},
	};
}

export async function fundedWallets(url: string, count: number): Promise<WalletSigner[]> {
	const wallets = Array.from({ length: count }, () =>
		createEoaSigner(`0x${randomBytes(32).toString("hex")}`),
	);
	await Promise.all(
		wallets.map((wallet) =>
			rpc(url, "anvil_setBalance", [wallet.address, `0x${TEST_BALANCE.toString(16)}`]),
		),
	);
	return wallets;
}

export async function nonce(url: string, address: string, tag = "latest"): Promise<number> {
	return Number(BigInt(await rpc<string>(url, "eth_getTransactionCount", [address, tag])));
}

export async function receipt(
	url: string,
	hash: string,
): Promise<{ status: string; contractAddress: string | null } | null> {
	return rpc(url, "eth_getTransactionReceipt", [hash]);
}

// Forge compiles the adjacent, readable Solidity source on demand. No bytecode fixture is checked in.
export async function counterBytecode(): Promise<`0x${string}`> {
	const root = fileURLToPath(new URL("./contracts/", import.meta.url));
	const { stdout } = await execFileAsync("forge", [
		"inspect",
		"MintCounter.sol:MintCounter",
		"bytecode",
		"--root",
		root,
		"--contracts",
		".",
		"--out",
		join(tmpdir(), `chaincannon-e2e-out-${process.pid}`),
		"--cache-path",
		join(tmpdir(), `chaincannon-e2e-cache-${process.pid}`),
	]);
	return stdout.trim() as `0x${string}`;
}

export async function deployCounter(url: string): Promise<`0x${string}`> {
	const accounts = await rpc<string[]>(url, "eth_accounts");
	const hash = await rpc<string>(url, "eth_sendTransaction", [
		{ from: accounts[0], data: await counterBytecode(), gas: "0x300000" },
	]);
	await until(async () => (await receipt(url, hash)) !== null);
	const deployed = await receipt(url, hash);
	if (deployed?.status !== "0x1" || !deployed.contractAddress)
		throw new E2EFailureError("Counter deployment failed");
	return deployed.contractAddress as `0x${string}`;
}
