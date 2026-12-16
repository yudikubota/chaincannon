#!/usr/bin/env tsx
/**
 * Dimension test CLI. See packages/bench/README.md ("Dimension test").
 *
 *   pnpm -C packages/bench dimension --chain base-sepolia
 *   pnpm -C packages/bench dimension --chain base --mainnet --max-spend 0.01
 *   pnpm -C packages/bench dimension --chain base-sepolia --sweep
 */
import { join } from "node:path";
import { config } from "dotenv";
import { BenchmarkConfigurationError, availableChains } from "../lib/types.js";
import { DIMENSION_USAGE, parseDimensionArgs } from "./args.js";
import { safeErrorSummary } from "./errors.js";
import { runMeasured, runSweepMode } from "./run.js";
import { openSession } from "./session.js";

config({ quiet: true });
config({ path: join(import.meta.dirname, "..", "..", "..", "..", ".env"), quiet: true });

async function main(): Promise<number> {
	const args = parseDimensionArgs(process.argv.slice(2));
	const session = await openSession(args);
	return args.sweepOnly ? runSweepMode(session) : runMeasured(session);
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		const summary =
			error instanceof BenchmarkConfigurationError
				? `${error.name}: ${error.message}`
				: safeErrorSummary(error);
		console.error(`\nDimension run failed: ${summary}`);
		console.error(DIMENSION_USAGE);
		console.error(`Chains: ${availableChains().join(", ")}`);
		process.exitCode = 1;
	});
