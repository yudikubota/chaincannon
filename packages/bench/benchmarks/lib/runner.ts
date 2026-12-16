#!/usr/bin/env tsx
/**
 * Benchmark runner — loads a profile, refills wallets as needed, and saves results.
 *
 * Usage:
 *   pnpm tsx benchmarks/lib/runner.ts --profile eth-transfer-staircase --chain base-sepolia
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { autoFund, ChainCannonBench } from "@chaincannon/bench";
import { config } from "dotenv";
import { createWalletSeeder } from "./fund-wallets.js";
import { installProfilePlugins } from "./runner-plugins.js";
import {
	deriveExecutionWallets,
	deriveTreasuryWallet,
	loadMnemonic,
	mnemonicFingerprint,
} from "./seed-wallets.js";
import type { BenchmarkManifest, BenchmarkProfile, ChainConfig } from "./types.js";
import { availableChains, BenchmarkConfigurationError, loadChain } from "./types.js";

config(); // load .env

// ─── CLI Argument Parsing ──────────────────────────────────────

function parseArgs(): { profileName: string; chainName: string } {
	const args = process.argv.slice(2);
	let profileName = "";
	let chainName = "";

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--profile" && args[i + 1]) {
			profileName = args[++i] as string;
		} else if (args[i] === "--chain" && args[i + 1]) {
			chainName = args[++i] as string;
		}
	}

	if (!profileName || !chainName) {
		console.error("Usage: pnpm tsx benchmarks/lib/runner.ts --profile <name> --chain <name>");
		console.error("");
		console.error("Available chains:", availableChains().join(", "));
		process.exit(1);
	}

	return { profileName, chainName };
}

// ─── Profile Loader ────────────────────────────────────────────

async function loadProfile(name: string): Promise<BenchmarkProfile> {
	if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
		console.error(
			`Invalid profile name: "${name}". Only alphanumeric, dash, and underscore allowed.`,
		);
		process.exit(1);
	}
	const path = join(import.meta.dirname, "..", "profiles", `${name}.ts`);
	try {
		const mod = await import(path);
		if (!mod.profile) {
			throw new BenchmarkConfigurationError(`Profile "${name}" must export a 'profile' constant`);
		}
		return mod.profile as BenchmarkProfile;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") {
			console.error(`Profile not found: ${name}`);
			console.error(`Expected file: benchmarks/profiles/${name}.ts`);
			process.exit(1);
		}
		throw err;
	}
}

// ─── Main ──────────────────────────────────────────────────────

async function main() {
	const { profileName, chainName } = parseArgs();

	let chain: ChainConfig;
	try {
		chain = loadChain(chainName);
	} catch (err) {
		console.error((err as Error).message);
		process.exit(1);
	}

	const profile = await loadProfile(profileName);
	const mnemonic = loadMnemonic();

	// Derive wallets
	const treasury = deriveTreasuryWallet(mnemonic);
	const executionWallets = deriveExecutionWallets(mnemonic, profile.walletCount);

	console.log("╔══════════════════════════════════════════════════╗");
	console.log("║           ChainCannon Benchmark Runner           ║");
	console.log("╚══════════════════════════════════════════════════╝");
	console.log();
	console.log(`  Profile:    ${profile.name} v${profile.version}`);
	console.log(`  Chain:      ${chain.name} (${chain.chainId})`);
	console.log(
		`  RPC:        ${chain.rpcEndpoints.map((endpoint) => endpoint.endpointId).join(", ")}`,
	);
	console.log(`  Treasury:   ${treasury.address}`);
	console.log(`  Wallets:    ${executionWallets.length} execution wallets`);
	console.log(`  Funding:    ${Number(profile.fundingPerWallet) / 1e18} ETH each`);
	console.log(`  Phases:     ${profile.phases.length}`);
	for (const p of profile.phases) {
		const ramp = p.rampTo !== undefined ? ` → ${p.rampTo}` : "";
		console.log(`    - ${(p.name ?? "unnamed").padEnd(16)} ${p.duration}s @ ${p.rate}${ramp} tx/s`);
	}
	console.log();

	// ─── Build results directory ─────────────────────────────────

	const startedAt = new Date();
	const runId = startedAt.toISOString().replace(/[:.]/g, "-");
	const resultsDir = join(
		import.meta.dirname,
		"..",
		"results",
		chain.name,
		`${profile.name}-${runId}`,
	);
	await mkdir(resultsDir, { recursive: true });

	// ─── Initialize ChainCannon ──────────────────────────────────

	const cannon = new ChainCannonBench({
		chainId: chain.chainId,
		wallets: executionWallets,
		rpcEndpoints: chain.rpcEndpoints,
		trackingTimeoutMs: 120_000,
		reportPath: join(resultsDir, "report.json"),
		treasury,
		...profile.cannonConfig,
	});

	// ─── Load plugins ────────────────────────────────────────────

	const seeder = createWalletSeeder();
	cannon.use(seeder.plugin);
	cannon.use(autoFund, {
		refundAmountWei: profile.fundingPerWallet,
		minTopUpWei: profile.fundingPerWallet / 4n,
		destinations: executionWallets.map((wallet) => wallet.address),
	});
	installProfilePlugins(cannon, profile.plugins ?? [], resultsDir);

	// ─── Progress logger ─────────────────────────────────────────

	let currentPhaseName: string | undefined;
	cannon.on("progress", (snap) => {
		if (snap.currentPhaseName !== currentPhaseName) {
			currentPhaseName = snap.currentPhaseName;
			console.log(`  [${snap.elapsed.toFixed(0)}s] ` + `Phase: ${currentPhaseName}`);
		}

		console.log(
			`  [${snap.elapsed.toFixed(0)}s] ` +
				`Sub: ${snap.submitted} | ` +
				`Conf: ${snap.confirmed} | ` +
				`Rev: ${snap.reverted} | ` +
				`Fail: ${snap.failed} | ` +
				`Drop: ${snap.dropped} | ` +
				`Unresolved: ${snap.unresolved} | ` +
				`In flight: ${snap.inFlight} | ` +
				`TPS: ${snap.currentTps.toFixed(1)} | ` +
				`p50: ${snap.endToEndLatency.p50}ms`,
		);
	});

	// ─── Fund and run ─────────────────────────────────────────────

	let completed = false;
	try {
		await cannon.init();
		console.log("─── Funding execution wallets from treasury ───\n");
		const funding = await seeder.seed({
			chain,
			wallets: executionWallets,
			fundingPerWallet: profile.fundingPerWallet,
		});
		console.log(`  Funded: ${funding.funded}, Failed: ${funding.failed}\n`);
		if (funding.failed > 0)
			throw new BenchmarkConfigurationError("Some execution wallets could not be funded");

		console.log("─── Running benchmark ─────────────────────────\n");
		const result = await cannon.fire({
			phases: profile.phases,
			transaction: profile.transaction,
		});

		const endedAt = new Date();

		// ─── Print report ────────────────────────────────────────────
		// printReport() already includes the block histogram and theoretical
		// analysis; don't re-emit them here or we duplicate the lib's output.

		console.log(`\n${cannon.printReport()}`);

		// ─── Save manifest ───────────────────────────────────────────

		const manifest: BenchmarkManifest = {
			profile: profile.name,
			profileVersion: profile.version,
			runId: startedAt.toISOString(),
			chain: {
				name: chain.name,
				chainId: chain.chainId,
				endpointIds: chain.rpcEndpoints.map((endpoint) => endpoint.endpointId),
			},
			walletCount: profile.walletCount,
			fundingPerWallet: profile.fundingPerWallet.toString(),
			phases: profile.phases,
			plugins: (profile.plugins ?? []).map((p) => ({ name: p.name, options: p.options })),
			startedAt: startedAt.toISOString(),
			endedAt: endedAt.toISOString(),
			durationSeconds: (endedAt.getTime() - startedAt.getTime()) / 1000,
			chaincannon: await getPackageVersion(),
			nodeVersion: process.version,
			walletSeedFingerprint: mnemonicFingerprint(mnemonic),
			treasuryAddress: treasury.address,
			executionWalletAddresses: executionWallets.map((w) => w.address),
		};

		const manifestPath = join(resultsDir, "manifest.json");
		await writeFile(
			manifestPath,
			JSON.stringify(
				manifest,
				(_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
				2,
			),
			"utf-8",
		);

		// ─── Save report ─────────────────────────────────────────────

		await cannon.saveReport();

		console.log("\n─── Results saved ─────────────────────────────\n");
		console.log(`  Manifest: ${manifestPath}`);
		console.log(`  Report:   ${join(resultsDir, "report.json")}`);
		console.log();

		// Summary line for quick comparison
		const s = result.summary;
		console.log(
			`  ${chain.name} | ${profile.name} v${profile.version} | ` +
				`${s.totalOperations} ops / ${s.totalSubmitted} sub / ${s.totalConfirmed} conf / ${s.totalUnresolved} unresolved | ` +
				`${s.settlementTps.toFixed(1)} TPS | ` +
				`p50: ${s.endToEndLatency.p50}ms p99: ${s.endToEndLatency.p99}ms`,
		);
		completed = true;
	} finally {
		await cannon.close({ mode: completed ? "drain" : "cancel" });
	}
}

async function getPackageVersion(): Promise<string> {
	const pkg: unknown = JSON.parse(
		await readFile(join(import.meta.dirname, "..", "..", "package.json"), "utf-8"),
	);
	if (typeof pkg !== "object" || pkg === null || !("version" in pkg)) return "unknown";
	return typeof pkg.version === "string" ? pkg.version : "unknown";
}

main().catch((err) => {
	const name = err instanceof Error ? err.name : "UnknownError";
	const message =
		err instanceof Error
			? err.message.replace(/\b(?:https?|wss?):\/\/\S+/gi, "[RPC endpoint]")
			: "unknown failure";
	console.error(`\nBenchmark failed: ${name}: ${message}`);
	process.exit(1);
});
