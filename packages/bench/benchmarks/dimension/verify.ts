import { setTimeout as sleep } from "node:timers/promises";
import type { Address } from "viem";
import { readTotalSupply } from "./counter-contract.js";
import { type MintedScan, scanMintedLogs } from "./log-scan.js";
import type { ReadPool } from "./read-pool.js";
import type { MintRecord, RunRecorder } from "./recorder.js";
import { checkSuccessRate } from "./success-rate.js";

export type CheckStatus = "PASS" | "FAIL" | "SKIP";

export interface CheckResult {
	readonly name: string;
	readonly status: CheckStatus;
	readonly detail: string;
}

export interface WalletStart {
	readonly address: Address;
	readonly startNonce: number;
}

export interface VerifyInput {
	readonly pool: ReadPool;
	readonly counter: Address;
	readonly startBlock: bigint;
	readonly supplyBefore: bigint;
	readonly idBase: bigint;
	readonly idSpan: bigint;
	readonly wallets: readonly WalletStart[];
	readonly recorder: RunRecorder;
	readonly unresolvedAtClose: number;
	/** Whether the deliberately underfunded wallet really began below its first-send need. */
	readonly lowWalletStartedLow: boolean;
	readonly plannedMints: number;
	readonly operationsCreated: number;
	readonly cutBySpendCap: boolean;
	readonly minSuccessBps: bigint;
}

export interface VerificationReport {
	readonly checks: CheckResult[];
	readonly endBlock: string;
	readonly landedMints: number;
	readonly supplyBefore: string;
	readonly supplyAfter: string;
}

const HEAD_SYNC_TIMEOUT_MS = 60_000;

/** Every assertion here is derived from chain state; lib counters only supply the expectations. */
export async function verifyRun(input: VerifyInput): Promise<VerificationReport> {
	const endBlock = await settleHead(input.pool);
	const scan = await scanMintedLogs({
		pool: input.pool,
		counter: input.counter,
		fromBlock: input.startBlock,
		toBlock: endBlock,
		idBase: input.idBase,
		idSpan: input.idSpan,
	});
	const supplyAfter = await readTotalSupply(input.pool, input.counter, endBlock);
	const mints = [...input.recorder.mints.values()];
	const confirmed = mints.filter((mint) => !mint.reverted);
	const checks = [
		checkConfirmedOnce(confirmed, scan),
		checkNoDuplicates(scan),
		checkFailedAbsent(input.recorder, scan),
		checkNoOrphans(confirmed, scan),
		checkSupply(confirmed.length, supplyAfter - input.supplyBefore, scan),
		...(await checkNonces(input, mints, scan)),
		checkUnknown(input),
		checkAutoFund(input),
		checkSuccessRate({
			plannedMints: input.plannedMints,
			operationsCreated: input.operationsCreated,
			cutBySpendCap: input.cutBySpendCap,
			confirmed: confirmed.length,
			minSuccessBps: input.minSuccessBps,
		}),
	];
	return {
		checks,
		endBlock: endBlock.toString(),
		landedMints: scan.totalInRange,
		supplyBefore: input.supplyBefore.toString(),
		supplyAfter: supplyAfter.toString(),
	};
}

/** Pick a head every endpoint has reached so lagging providers cannot hide recent logs. */
async function settleHead(pool: ReadPool): Promise<bigint> {
	const head = await pool.read("getBlockNumber", (client) => client.getBlockNumber());
	const deadline = performance.now() + HEAD_SYNC_TIMEOUT_MS;
	while (performance.now() < deadline) {
		const heads = await Promise.all(
			pool.endpointIds.map((_, index) =>
				pool.onEndpoint(index, (client) => client.getBlockNumber()).catch(() => 0n),
			),
		);
		if (heads.every((value) => value >= head)) return head;
		await sleep(1_000);
	}
	return head;
}

function result(name: string, ok: boolean, detail: string): CheckResult {
	return { name, status: ok ? "PASS" : "FAIL", detail };
}

function checkConfirmedOnce(confirmed: readonly MintRecord[], scan: MintedScan): CheckResult {
	let missing = 0;
	let repeated = 0;
	for (const mint of confirmed) {
		const count = scan.countById.get(mint.id) ?? 0;
		if (count === 0) missing++;
		if (count > 1) repeated++;
	}
	return result(
		"confirmed-ids-minted-once",
		missing === 0 && repeated === 0,
		`confirmed=${confirmed.length} missingOnChain=${missing} mintedMoreThanOnce=${repeated}`,
	);
}

function checkNoDuplicates(scan: MintedScan): CheckResult {
	const duplicates = [...scan.countById.values()].filter((count) => count > 1).length;
	return result("no-id-minted-twice", duplicates === 0, `duplicateIds=${duplicates}`);
}

function checkFailedAbsent(recorder: RunRecorder, scan: MintedScan): CheckResult {
	let landed = 0;
	for (const operationId of recorder.failedOperationIds) {
		const id = recorder.ids.get(operationId);
		if (id !== undefined && (scan.countById.get(id) ?? 0) > 0) landed++;
	}
	return result(
		"not-submitted-ids-absent",
		landed === 0,
		`libFailed=${recorder.failedOperationIds.size} landedAnyway=${landed}`,
	);
}

function checkNoOrphans(confirmed: readonly MintRecord[], scan: MintedScan): CheckResult {
	const known = new Set(confirmed.map((mint) => mint.id));
	const orphans = [...scan.countById.keys()].filter((id) => !known.has(id)).length;
	return result("no-landed-mint-unreported", orphans === 0, `onChainNotConfirmedByLib=${orphans}`);
}

function checkSupply(confirmed: number, delta: bigint, scan: MintedScan): CheckResult {
	const ok = delta === BigInt(confirmed) && scan.totalInRange === confirmed;
	return result(
		"total-supply-delta-equals-confirmed",
		ok,
		`supplyDelta=${delta} confirmed=${confirmed} logsInRange=${scan.totalInRange}`,
	);
}

async function checkNonces(
	input: VerifyInput,
	mints: readonly MintRecord[],
	scan: MintedScan,
): Promise<CheckResult[]> {
	const readings = await Promise.all(input.wallets.map((wallet) => readNonces(input, wallet)));
	const revertedByWallet = new Map<string, number>();
	for (const mint of mints.filter((record) => record.reverted))
		revertedByWallet.set(mint.wallet.toLowerCase(), (revertedByWallet.get(mint.wallet.toLowerCase()) ?? 0) + 1);
	let mismatched = 0;
	let gapped = 0;
	input.wallets.forEach((wallet, index) => {
		const key = wallet.address.toLowerCase();
		const landed = (scan.countByMinter.get(key) ?? 0) + (revertedByWallet.get(key) ?? 0);
		const reading = readings[index];
		if (reading?.latest !== wallet.startNonce + landed) mismatched++;
		if (reading?.latest !== reading?.pending) gapped++;
	});
	return [
		result("wallet-nonce-equals-start-plus-landed", mismatched === 0, `walletsMismatched=${mismatched}`),
		result("latest-nonce-equals-pending", gapped === 0, `walletsWithPendingGap=${gapped}`),
	];
}

function readNonces(input: VerifyInput, wallet: WalletStart) {
	return input.pool.read("getTransactionCount", async (client) => ({
		latest: await client.getTransactionCount({ address: wallet.address, blockTag: "latest" }),
		pending: await client.getTransactionCount({ address: wallet.address, blockTag: "pending" }),
	}));
}

function checkUnknown(input: VerifyInput): CheckResult {
	const unknown = input.recorder.unknownOperationIds.size;
	return result(
		"zero-operations-unknown",
		unknown === 0 && input.unresolvedAtClose === 0,
		`unknownAtEnd=${unknown} unresolvedAtClose=${input.unresolvedAtClose}`,
	);
}

function checkAutoFund(input: VerifyInput): CheckResult {
	const topUps = input.recorder.maintenanceTotals().autoFundCount;
	if (!input.lowWalletStartedLow)
		return { name: "autofund-exercised", status: "SKIP", detail: "low wallet began above target" };
	const estimationFailures =
		input.recorder.failureKinds.get("SubmissionFailedError/preparation/estimation") ?? 0;
	return result(
		"autofund-exercised",
		topUps > 0,
		`autoFundTopUps=${topUps} estimationFailures=${estimationFailures}`,
	);
}
