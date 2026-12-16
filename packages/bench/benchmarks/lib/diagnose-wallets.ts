#!/usr/bin/env tsx
/**
 * Diagnose execution wallets — for each derived wallet, query every configured
 * RPC and print: balance, latest nonce (mined), pending nonce (mined + mempool),
 * and the gap (pending - latest = txs sitting in the mempool).
 *
 * A persistent gap > 0 across multiple RPCs means the wallet has stuck txs
 * that need to be replaced (same nonce, ≥110% gas).
 *
 * Usage:
 *   pnpm tsx benchmarks/lib/diagnose-wallets.ts --chain base-sepolia [--count 16]
 */
import { config } from "dotenv";
import { type Address, createPublicClient, http, type PublicClient } from "viem";
import { deriveExecutionWallets, loadMnemonic } from "./seed-wallets.js";
import { BenchmarkConfigurationError, loadChain } from "./types.js";

config();

function parseArgs(): { chainName: string; count: number } {
	const args = process.argv.slice(2);
	let chainName = "base-sepolia";
	let count = 16;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--chain" && args[i + 1]) chainName = args[++i] as string;
		else if (args[i] === "--count" && args[i + 1]) count = Number.parseInt(args[++i] as string, 10);
	}
	return { chainName, count };
}

function fmtEth(wei: bigint): string {
	const eth = Number(wei) / 1e18;
	if (eth >= 0.0001) return `${eth.toFixed(6)} ETH`;
	return `${wei} wei`;
}

interface WalletReport {
	address: string;
	balance: bigint | null;
	perRpc: Array<{
		endpointId: string;
		latest: number | null;
		pending: number | null;
		error?: string;
	}>;
}

async function diagnoseWallet(
	address: Address,
	clients: Array<{ endpointId: string; client: PublicClient }>,
): Promise<WalletReport> {
	const balanceClient = clients[0];
	if (!balanceClient) throw new BenchmarkConfigurationError("no RPC clients configured");
	let balance: bigint | null = null;
	try {
		balance = await balanceClient.client.getBalance({ address });
	} catch {
		// fall through, leave null
	}

	const perRpc = await Promise.all(
		clients.map(async ({ endpointId, client }) => {
			try {
				const [latest, pending] = await Promise.all([
					client.getTransactionCount({ address, blockTag: "latest" }),
					client.getTransactionCount({ address, blockTag: "pending" }),
				]);
				return { endpointId, latest, pending };
			} catch (err) {
				return {
					endpointId,
					latest: null,
					pending: null,
					error: err instanceof Error ? err.name : "request failed",
				};
			}
		}),
	);

	return { address, balance, perRpc };
}

function printReport(report: WalletReport, idx: number): void {
	const balStr = report.balance === null ? "?" : fmtEth(report.balance);
	console.log(`\n[${String(idx).padStart(2, "0")}] ${report.address}  balance: ${balStr}`);
	for (const row of report.perRpc) {
		const label = row.endpointId.padEnd(36);
		if (row.error) {
			console.log(`     ${label}  ERROR: ${row.error}`);
			continue;
		}
		const latest = row.latest ?? 0;
		const pending = row.pending ?? 0;
		const gap = pending - latest;
		const gapStr = gap === 0 ? "ok" : `STUCK: ${gap}`;
		console.log(
			`     ${label}  latest=${String(latest).padStart(6)}  pending=${String(pending).padStart(6)}  ${gapStr}`,
		);
	}
}

async function main(): Promise<void> {
	const { chainName, count } = parseArgs();
	const chain = loadChain(chainName);
	const mnemonic = loadMnemonic();
	const wallets = deriveExecutionWallets(mnemonic, count);

	console.log(`\nDiagnosing ${count} wallets on ${chain.name} (chainId ${chain.chainId})`);
	console.log(`RPCs: ${chain.rpcEndpoints.map((endpoint) => endpoint.endpointId).join(", ")}\n`);

	const clients = chain.rpcEndpoints.map(({ endpointId, url }) => ({
		endpointId,
		client: createPublicClient({ transport: http(url) }),
	}));

	let totalStuck = 0;
	let totalBalance = 0n;
	for (let i = 0; i < wallets.length; i++) {
		const w = wallets[i];
		if (!w) continue;
		const report = await diagnoseWallet(w.address, clients);
		printReport(report, i);
		if (report.balance !== null) totalBalance += report.balance;
		// Use the max gap reported across RPCs as the authoritative count
		const maxGap = report.perRpc
			.map((r) => (r.latest !== null && r.pending !== null ? r.pending - r.latest : 0))
			.reduce((a, b) => Math.max(a, b), 0);
		totalStuck += maxGap;
	}

	console.log("\n─── Summary ───────────────────────────────");
	console.log(`Wallets checked:   ${wallets.length}`);
	console.log(`Total balance:     ${fmtEth(totalBalance)}`);
	console.log(`Total stuck txs:   ${totalStuck}`);
	console.log("");
}

main().catch((err) => {
	console.error("diagnose failed:", err instanceof Error ? err.name : "diagnostic request failed");
	process.exit(1);
});
