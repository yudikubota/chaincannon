import { join } from "node:path";
import type { HDAccount, LocalAccount } from "viem/accounts";
import { executionAccount, loadMnemonic, treasuryAccount } from "../lib/seed-wallets.js";
import { type ChainConfig, type ChainMeta, chainMeta, loadChain } from "../lib/types.js";
import type { DimensionArgs } from "./args.js";
import { DimensionConfigError, MainnetGuardError } from "./errors.js";
import { checkChainIds } from "./preflight.js";
import { ReadPool } from "./read-pool.js";

export interface DimensionSession {
	readonly args: DimensionArgs;
	readonly meta: ChainMeta;
	readonly chain: ChainConfig;
	readonly mnemonic: string;
	readonly treasury: LocalAccount;
	readonly wallets: readonly HDAccount[];
	readonly pool: ReadPool;
	readonly runId: string;
	readonly resultsDir: string;
}

const RESULTS_ROOT = join(import.meta.dirname, "..", "results");

/** Applies the mainnet guards, derives wallets, and verifies every endpoint's chainId. */
export async function openSession(args: DimensionArgs): Promise<DimensionSession> {
	const meta = chainMeta(args.chain);
	if (!meta) throw new DimensionConfigError("--chain");
	assertMainnetGuards(meta, args);
	const chain = loadChain(args.chain);
	const mnemonic = loadMnemonic();
	const pool = new ReadPool(chain.rpcEndpoints);
	await checkChainIds(pool, chain.chainId);
	const runId = new Date().toISOString().replace(/[:.]/g, "-");
	return {
		args,
		meta,
		chain,
		mnemonic,
		treasury: treasuryAccount(mnemonic),
		wallets: Array.from({ length: args.wallets }, (_, i) => executionAccount(mnemonic, i)),
		pool,
		runId,
		resultsDir: join(RESULTS_ROOT, chain.name, `dimension-${runId}`),
	};
}

function assertMainnetGuards(meta: ChainMeta, args: DimensionArgs): void {
	if (!meta.mainnet) return;
	if (!args.mainnet) throw new MainnetGuardError("--mainnet");
	if (!args.sweepOnly && args.maxSpendWei === undefined) throw new MainnetGuardError("--max-spend");
}

export function counterFromEnv(meta: ChainMeta): string | undefined {
	return process.env[meta.envKey.replace(/^RPC_/, "DIMENSION_COUNTER_")];
}
