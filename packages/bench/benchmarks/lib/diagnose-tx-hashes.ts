#!/usr/bin/env tsx
/**
 * Diagnose specific tx hashes across all RPC backends.
 * Prints, for each backend × hash combo:
 *   - getTransactionByHash result (in mempool or mined)
 *   - getTransactionReceipt result (mined and indexed)
 *
 * Also prints wallet nonce state across backends so we can spot divergence.
 */
import { config } from "dotenv";
import { type Address, createPublicClient, type Hash, http } from "viem";
import { loadChain } from "./types.js";

config();

const TX_HASHES = process.argv.slice(2).filter((a) => a.startsWith("0x"));
const WALLET = process.argv.find((a) => a.startsWith("--wallet="))?.split("=")[1];
const CHAIN = process.argv.find((a) => a.startsWith("--chain="))?.split("=")[1] ?? "base-sepolia";

if (TX_HASHES.length === 0 && !WALLET) {
	console.error(
		"Usage: tsx diagnose-tx-hashes.ts <hash1> <hash2>... [--wallet=0x...] [--chain=base-sepolia]",
	);
	process.exit(1);
}

async function main() {
	const chain = loadChain(CHAIN);
	const clients = chain.rpcEndpoints.map(({ endpointId, url }) => ({
		endpointId,
		client: createPublicClient({ transport: http(url) }),
	}));

	console.log(`\n=== Chain: ${chain.name} ===`);
	console.log(`Backends: ${clients.length}`);
	for (const c of clients) console.log(`  - ${c.endpointId}`);
	console.log();

	if (WALLET) {
		console.log(`=== Wallet ${WALLET} nonce state ===`);
		for (const { endpointId, client } of clients) {
			try {
				const [latest, pending] = await Promise.all([
					client.getTransactionCount({ address: WALLET as Address, blockTag: "latest" }),
					client.getTransactionCount({ address: WALLET as Address, blockTag: "pending" }),
				]);
				console.log(`  ${endpointId.padEnd(24)} latest=${latest}  pending=${pending}`);
			} catch (e) {
				console.log(
					`  ${endpointId.padEnd(24)} ERROR: ${e instanceof Error ? e.name : "request failed"}`,
				);
			}
		}
		console.log();
	}

	for (const hash of TX_HASHES) {
		console.log(`=== ${hash} ===`);
		for (const { endpointId, client } of clients) {
			const tag = endpointId.padEnd(24);
			try {
				const [tx, rcpt] = await Promise.all([
					client.request({ method: "eth_getTransactionByHash", params: [hash as Hash] }),
					client.request({ method: "eth_getTransactionReceipt", params: [hash as Hash] }),
				]);
				const txStr = tx ? "TX_FOUND" : "TX_NULL  ";
				const rcptStr = rcpt
					? `RCPT_BLOCK=${BigInt(rcpt.blockNumber)} status=${rcpt.status}`
					: "RCPT_NULL";
				console.log(`  ${tag} ${txStr}  ${rcptStr}`);
				if (tx) {
					console.log(
						`      nonce=${BigInt(tx.nonce)} from=${tx.from} block=${tx.blockNumber ? BigInt(tx.blockNumber) : "pending"}`,
					);
				}
			} catch (e) {
				console.log(`  ${tag} ERROR: ${e instanceof Error ? e.name : "request failed"}`);
			}
		}
		console.log();
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.name : "diagnostic request failed");
	process.exit(1);
});
