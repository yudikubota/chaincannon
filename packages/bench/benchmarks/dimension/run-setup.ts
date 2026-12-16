import { join } from "node:path";
import {
	autoFund,
	ChainCannonBench,
	type ProgressSnapshot,
	type RpcEndpointOptions,
	type WalletSigner,
} from "@chaincannon/bench";
import { type Address, isAddress } from "viem";
import { createWalletSeeder } from "../lib/fund-wallets.js";
import { mapLimit } from "../lib/map-limit.js";
import { deriveExecutionWallets, deriveTreasuryWallet } from "../lib/seed-wallets.js";
import { assertCounterHasCode, deployCounter, readTotalSupply } from "./counter-contract.js";
import { DimensionConfigError, FundingFailedError } from "./errors.js";
import type { CostEstimate } from "./preflight.js";
import { counterFromEnv, type DimensionSession } from "./session.js";
import type { WalletStart } from "./verify.js";

const READ_CONCURRENCY = 4;

export const FUNDING_CONCURRENCY = 4;
const PROGRESS_EVERY = 5;

export interface PreparedCounter {
	readonly address: Address;
	readonly deployedThisRun: boolean;
	readonly deployWei: bigint;
}

export interface StartState {
	readonly startBlock: bigint;
	readonly supplyBefore: bigint;
	readonly nonces: WalletStart[];
	readonly lowWalletStartedLow: boolean;
}

export function requestedCounter(session: DimensionSession): Address | undefined {
	const raw = session.args.counter ?? counterFromEnv(session.meta);
	if (raw === undefined || raw === "") return undefined;
	if (!isAddress(raw)) throw new DimensionConfigError("counter address");
	return raw;
}

export async function prepareCounter(session: DimensionSession): Promise<PreparedCounter> {
	const existing = requestedCounter(session);
	if (existing) {
		await assertCounterHasCode(session.pool, existing);
		return { address: existing, deployedThisRun: false, deployWei: 0n };
	}
	const { address, receipt } = await deployCounter(session.pool, session.treasury);
	return {
		address,
		deployedThisRun: true,
		deployWei: receipt.gasUsed * receipt.effectiveGasPrice,
	};
}

export async function captureStartState(
	session: DimensionSession,
	counter: Address,
	lowTargetWei: bigint | undefined,
): Promise<StartState> {
	const { pool, wallets } = session;
	const startBlock = await pool.read("getBlockNumber", (c) => c.getBlockNumber());
	const supplyBefore = await readTotalSupply(pool, counter);
	const nonces = await mapLimit(wallets, READ_CONCURRENCY, async (wallet) => ({
			address: wallet.address,
			startNonce: await pool.read("getTransactionCount", (c) =>
				c.getTransactionCount({ address: wallet.address, blockTag: "latest" }),
			),
		}));
	const lowWallet = wallets[wallets.length - 1];
	const lowBalance = lowWallet
		? await pool.read("getBalance", (c) => c.getBalance({ address: lowWallet.address }))
		: 0n;
	const lowWalletStartedLow = lowTargetWei !== undefined && lowBalance <= lowTargetWei;
	return { startBlock, supplyBefore, nonces, lowWalletStartedLow };
}

/** Treasury plus every derived wallet, used for the measured net-cost figure. */
export async function totalBalanceWei(session: DimensionSession): Promise<bigint> {
	const addresses = [session.treasury, ...session.wallets].map((account) => account.address);
	const balances = await mapLimit(addresses, READ_CONCURRENCY, (address) =>
		session.pool.read("getBalance", (c) => c.getBalance({ address })),
	);
	return balances.reduce((sum, balance) => sum + balance, 0n);
}

export interface CannonBundle {
	readonly cannon: ChainCannonBench;
	readonly seed: () => Promise<void>;
	readonly signers: WalletSigner[];
}

export interface CannonSetup {
	readonly session: DimensionSession;
	readonly endpoints: readonly RpcEndpointOptions[];
	readonly estimate: CostEstimate;
}

export function buildCannon({ session, endpoints, estimate }: CannonSetup): CannonBundle {
	const signers = deriveExecutionWallets(session.mnemonic, session.wallets.length);
	const cannon = new ChainCannonBench({
		chainId: session.chain.chainId,
		wallets: signers,
		treasury: deriveTreasuryWallet(session.mnemonic),
		rpcEndpoints: endpoints,
		trackingTimeoutMs: 180_000,
		maxInFlight: session.args.maxInFlight,
		maintenanceSlots: FUNDING_CONCURRENCY,
		reportPath: join(session.resultsDir, "bench-report.json"),
	});
	const seeder = createWalletSeeder();
	cannon.use(seeder.plugin);
	cannon.use(autoFund, {
		refundAmountWei: estimate.walletTargetWei,
		minTopUpWei: estimate.walletTargetWei / 4n,
		destinations: session.wallets.map((wallet) => wallet.address),
	});
	cannon.on("progress", progressPrinter());
	const lowIndex = session.args.noLowWallet ? -1 : session.wallets.length - 1;
	const targets = session.wallets.map((_, i) =>
		i === lowIndex ? estimate.lowWalletTargetWei : estimate.walletTargetWei,
	);
	const seed = async (): Promise<void> => {
		const funding = await seeder.seed({
			chain: { ...session.chain, rpcEndpoints: [...endpoints] },
			wallets: signers,
			fundingPerWallet: estimate.walletTargetWei,
			targets,
			concurrency: FUNDING_CONCURRENCY,
		});
		if (funding.failed > 0) throw new FundingFailedError(funding.failed);
	};
	return { cannon, seed, signers };
}

function progressPrinter(): (snap: ProgressSnapshot) => void {
	let ticks = 0;
	return (snap) => {
		if (ticks++ % PROGRESS_EVERY !== 0) return;
		console.log(
			`  [${snap.elapsed.toFixed(0)}s] ${snap.currentPhaseName ?? "phase"} ` +
				`sub ${snap.submitted} conf ${snap.confirmed} fail ${snap.failed} ` +
				`unresolved ${snap.unresolved} inflight ${snap.inFlight} tps ${snap.currentTps.toFixed(1)} ` +
				`p50 ${snap.endToEndLatency.p50}ms`,
		);
	};
}
