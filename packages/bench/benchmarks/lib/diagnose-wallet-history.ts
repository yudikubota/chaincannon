#!/usr/bin/env tsx
/**
 * Walk a block range, dump every tx from the given wallet, including its hash
 * and nonce. Useful to verify whether the chain saw nonces matching the cannon's
 * locally computed hashes, or whether different hashes are mined.
 */
import { config } from "dotenv";
import { createPublicClient, http } from "viem";
import { BenchmarkConfigurationError, loadChain } from "./types.js";

config();

const args = process.argv.slice(2);
const WALLET = args
	.find((a) => a.startsWith("--wallet="))
	?.split("=")[1]
	?.toLowerCase();
const FROM = Number(args.find((a) => a.startsWith("--from="))?.split("=")[1] ?? 0);
const TO = Number(args.find((a) => a.startsWith("--to="))?.split("=")[1] ?? 0);
const CHAIN = args.find((a) => a.startsWith("--chain="))?.split("=")[1] ?? "base-sepolia";

if (!WALLET || !FROM || !TO) {
	console.error(
		"Usage: tsx diagnose-wallet-history.ts --wallet=0x... --from=N --to=N [--chain=base-sepolia]",
	);
	process.exit(1);
}

async function main() {
	const chain = loadChain(CHAIN);
	const endpoint = chain.rpcEndpoints[0];
	if (!endpoint) throw new BenchmarkConfigurationError("No RPC endpoint configured");
	const client = createPublicClient({ transport: http(endpoint.url) });

	console.log(`\n=== Wallet ${WALLET} txs in blocks ${FROM}-${TO} ===`);
	console.log(`Chain: ${chain.name}, RPC: ${endpoint.endpointId}\n`);

	const found: { block: number; nonce: number; hash: string }[] = [];

	for (let blockNum = FROM; blockNum <= TO; blockNum++) {
		const block = await client.getBlock({
			blockNumber: BigInt(blockNum),
			includeTransactions: true,
		});

		if (!block) continue;

		for (const tx of block.transactions) {
			if (tx.from?.toLowerCase() === WALLET) {
				found.push({ block: blockNum, nonce: tx.nonce, hash: tx.hash });
			}
		}
	}

	if (found.length === 0) {
		console.log("No txs found from this wallet in this block range.");
		return;
	}

	found.sort((a, b) => a.nonce - b.nonce);
	for (const f of found) {
		console.log(`  block=${f.block}  nonce=${String(f.nonce).padStart(4)}  hash=${f.hash}`);
	}

	const minNonce = found[0]?.nonce ?? 0;
	const maxNonce = found[found.length - 1]?.nonce ?? 0;
	const seenNonces = new Set(found.map((f) => f.nonce));
	const missing: number[] = [];
	for (let n = minNonce; n <= maxNonce; n++) {
		if (!seenNonces.has(n)) missing.push(n);
	}
	if (missing.length > 0) {
		console.log(`\n  GAPS in nonce sequence: ${missing.join(", ")}`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.name : "diagnostic request failed");
	process.exit(1);
});
