import type { Address } from "viem";
import { MINTED_TOPIC } from "./counter-contract.js";
import { RpcReadError, VerificationScanError } from "./errors.js";
import type { ReadPool } from "./read-pool.js";

const INITIAL_CHUNK = 2_000n;
const MAX_CHUNK = 5_000n;
const MIN_CHUNK = 5n;

export interface MintedScan {
	/** Mint count per id, run-range ids only. */
	readonly countById: Map<bigint, number>;
	/** Landed mints per minter address (lowercase). */
	readonly countByMinter: Map<string, number>;
	readonly totalInRange: number;
}

export interface ScanInput {
	readonly pool: ReadPool;
	readonly counter: Address;
	readonly fromBlock: bigint;
	readonly toBlock: bigint;
	/** Only ids within [idBase, idBase + idSpan) are counted. */
	readonly idBase: bigint;
	readonly idSpan: bigint;
}

/** Chunked eth_getLogs that shrinks the block window whenever a provider rejects the range. */
export async function scanMintedLogs(input: ScanInput): Promise<MintedScan> {
	const scan: MintedScan = { countById: new Map(), countByMinter: new Map(), totalInRange: 0 };
	let total = 0;
	let chunk = INITIAL_CHUNK;
	let from = input.fromBlock;
	while (from <= input.toBlock) {
		const to = from + chunk - 1n > input.toBlock ? input.toBlock : from + chunk - 1n;
		const logs = await tryFetch(input, from, to);
		if (logs === undefined) {
			if (chunk <= MIN_CHUNK) throw new VerificationScanError("range-too-small");
			chunk = chunk / 2n > MIN_CHUNK ? chunk / 2n : MIN_CHUNK;
			continue;
		}
		total += absorb(scan, logs, input);
		from = to + 1n;
		chunk = chunk * 2n > MAX_CHUNK ? MAX_CHUNK : chunk * 2n;
	}
	return { ...scan, totalInRange: total };
}

async function tryFetch(
	input: ScanInput,
	fromBlock: bigint,
	toBlock: bigint,
): Promise<unknown[] | undefined> {
	try {
		const result = await input.pool.raw("eth_getLogs", [
			{
				address: input.counter,
				topics: [MINTED_TOPIC],
				fromBlock: `0x${fromBlock.toString(16)}`,
				toBlock: `0x${toBlock.toString(16)}`,
			},
		]);
		return Array.isArray(result) ? result : undefined;
	} catch (error) {
		if (error instanceof RpcReadError) return undefined;
		throw error;
	}
}

function absorb(scan: MintedScan, logs: readonly unknown[], input: ScanInput): number {
	let counted = 0;
	for (const log of logs) {
		const { id, minter } = parseMinted(log);
		if (id < input.idBase || id >= input.idBase + input.idSpan) continue;
		scan.countById.set(id, (scan.countById.get(id) ?? 0) + 1);
		scan.countByMinter.set(minter, (scan.countByMinter.get(minter) ?? 0) + 1);
		counted++;
	}
	return counted;
}

function parseMinted(log: unknown): { id: bigint; minter: string } {
	if (typeof log !== "object" || log === null || !("topics" in log) || !Array.isArray(log.topics))
		throw new VerificationScanError("malformed-log");
	const [, idTopic, minterTopic] = log.topics as unknown[];
	if (typeof idTopic !== "string" || typeof minterTopic !== "string")
		throw new VerificationScanError("malformed-log");
	return { id: BigInt(idTopic), minter: `0x${minterTopic.slice(-40)}`.toLowerCase() };
}
