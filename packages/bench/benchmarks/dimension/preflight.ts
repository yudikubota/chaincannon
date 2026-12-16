import type { Address } from "viem";
import { estimateL1Fee } from "viem/op-stack";
import type { ChainMeta } from "../lib/types.js";
import { encodeMint } from "./counter-contract.js";
import { ChainIdMismatchError, InsufficientTreasuryError, RpcReadError } from "./errors.js";
import type { RunPlan } from "./plan.js";
import type { ReadPool } from "./read-pool.js";

const BASE_MINT_GAS = 70_000n;
const TRANSFER_GAS = 21_000n;
const DEPLOY_GAS = 300_000n;
const CALLDATA_ALLOWANCE_GAS = 25_000n;
const FEE_HEADROOM_BPS = 15_000n;
const FLOAT_HEADROOM_BPS = 15_000n;
const CAPPED_FLOAT_HEADROOM_BPS = 11_000n;
const COST_SAFETY_BPS = 13_000n;
const LOW_WALLET_MINTS = 20n;
const LOW_WALLET_SHARE_DIVISOR = 2n;
const BPS = 10_000n;

export interface CostEstimate {
	readonly maxFeePerGasWei: bigint;
	/** Unpadded network gas price used to size the deliberately underfunded wallet. */
	readonly quotedGasPriceWei: bigint;
	readonly mintGas: bigint;
	readonly perMintWei: bigint;
	readonly l1FeePerTxWei: bigint;
	readonly deployWei: bigint;
	readonly fundingWei: bigint;
	readonly sweepWei: bigint;
	readonly mintsWei: bigint;
	/** Gas actually burned: deploy + funding + mints + sweep, with safety margin. */
	readonly consumedWei: bigint;
	readonly walletTargetWei: bigint;
	readonly lowWalletTargetWei: bigint;
	/** Treasury value parked in wallets; recovered by the sweep. */
	readonly floatWei: bigint;
	readonly requiredTreasuryWei: bigint;
}

export interface PreflightInput {
	readonly pool: ReadPool;
	readonly meta: ChainMeta;
	readonly plan: RunPlan;
	readonly walletCount: number;
	readonly treasury: Address;
	readonly deployNeeded: boolean;
	/** With a spend cap, wallets are prefunded only up to the cap and autoFund refills the rest. */
	readonly maxSpendWei?: bigint;
}

export interface PreflightResult {
	readonly estimate: CostEstimate;
	readonly treasuryBalanceWei: bigint;
}

/** Every endpoint must answer with the expected chainId before anything is signed. */
export async function checkChainIds(pool: ReadPool, expected: number): Promise<void> {
	for (const [index, endpointId] of pool.endpointIds.entries()) {
		const actual = await readChainId(pool, index, endpointId);
		if (actual !== expected) throw new ChainIdMismatchError(endpointId, expected, actual);
	}
}

async function readChainId(pool: ReadPool, index: number, endpointId: string): Promise<number> {
	try {
		return await pool.onEndpoint(index, (client) => client.getChainId());
	} catch (error) {
		const name = error instanceof Error ? error.name : "UnknownError";
		throw new RpcReadError("eth_chainId", [endpointId], [name]);
	}
}

export async function runPreflight(input: PreflightInput): Promise<PreflightResult> {
	const { pool, treasury } = input;
	const quotedGasPriceWei = await pool.read("getGasPrice", (client) => client.getGasPrice());
	const maxFeePerGasWei = await quoteMaxFee(pool, quotedGasPriceWei);
	const l1FeePerTxWei = input.meta.l1Fee ? await quoteL1Fee(pool, treasury) : 0n;
	const extraGas = await quoteExtraGas(pool, treasury);
	const estimate = buildEstimate({ input, maxFeePerGasWei, quotedGasPriceWei, l1FeePerTxWei, extraGas });
	const treasuryBalanceWei = await pool.read("getBalance", (c) => c.getBalance({ address: treasury }));
	if (treasuryBalanceWei < estimate.requiredTreasuryWei)
		throw new InsufficientTreasuryError(treasuryBalanceWei, estimate.requiredTreasuryWei);
	return { estimate, treasuryBalanceWei };
}

async function quoteMaxFee(pool: ReadPool, gasPrice: bigint): Promise<bigint> {
	const eip1559 = await pool
		.read("estimateFeesPerGas", (client) => client.estimateFeesPerGas())
		.catch(() => undefined);
	const quoted = eip1559?.maxFeePerGas ?? gasPrice;
	return ((quoted > gasPrice ? quoted : gasPrice) * FEE_HEADROOM_BPS) / BPS;
}

function quoteL1Fee(pool: ReadPool, account: Address): Promise<bigint> {
	return pool.read("estimateL1Fee", (client) =>
		estimateL1Fee(client, { account, to: account, data: encodeMint(1n), chain: undefined }),
	);
}

/** Chains such as Arbitrum fold L1 posting into gas; a calldata-bearing call to an EOA shows it. */
async function quoteExtraGas(pool: ReadPool, account: Address): Promise<bigint> {
	const gas = await pool
		.read("estimateGas", (client) =>
			client.estimateGas({ account, to: account, data: encodeMint(1n) }),
		)
		.catch(() => TRANSFER_GAS);
	return gas > CALLDATA_ALLOWANCE_GAS ? gas - CALLDATA_ALLOWANCE_GAS : 0n;
}

/** The low wallet must run dry mid-run, so it is funded for half of its share, never more than 20 mints. */
export function lowWalletMints(perWalletMints: bigint): bigint {
	const half = perWalletMints / LOW_WALLET_SHARE_DIVISOR;
	const bounded = half > LOW_WALLET_MINTS ? LOW_WALLET_MINTS : half;
	return bounded > 0n ? bounded : 1n;
}

interface EstimateInput {
	readonly input: PreflightInput;
	readonly maxFeePerGasWei: bigint;
	readonly quotedGasPriceWei: bigint;
	readonly l1FeePerTxWei: bigint;
	readonly extraGas: bigint;
}

function buildEstimate({
	input,
	maxFeePerGasWei,
	quotedGasPriceWei,
	l1FeePerTxWei,
	extraGas,
}: EstimateInput): CostEstimate {
	const mints = BigInt(input.plan.mints);
	const wallets = BigInt(input.walletCount);
	const mintGas = BASE_MINT_GAS + extraGas;
	const perMintWei = mintGas * maxFeePerGasWei + l1FeePerTxWei;
	const perTransferWei = (TRANSFER_GAS + extraGas) * maxFeePerGasWei + l1FeePerTxWei;
	const deployWei = input.deployNeeded ? DEPLOY_GAS * maxFeePerGasWei + l1FeePerTxWei * 4n : 0n;
	const fundingWei = wallets * perTransferWei;
	const sweepWei = wallets * perTransferWei;
	const mintsWei = (mints * perMintWei * COST_SAFETY_BPS) / BPS;
	const consumedWei = deployWei + fundingWei + sweepWei + mintsWei;
	const perWalletMints = (mints + wallets - 1n) / wallets;
	const shareTargetWei = (perWalletMints * perMintWei * FLOAT_HEADROOM_BPS) / BPS;
	const cap = input.maxSpendWei;
	const cappedTargetWei = cap === undefined ? shareTargetWei : (cap * CAPPED_FLOAT_HEADROOM_BPS) / BPS / wallets;
	const walletTargetWei = cappedTargetWei < shareTargetWei ? cappedTargetWei : shareTargetWei;
	const lowWalletTargetWei =
		lowWalletMints(perWalletMints) * (mintGas * quotedGasPriceWei + l1FeePerTxWei);
	const floatWei = walletTargetWei * (wallets - 1n) + lowWalletTargetWei;
	// Mints are paid from the float, so it is counted once, not on top of mintsWei.
	const fixedWei = deployWei + fundingWei + sweepWei;
	const mintCapitalWei = floatWei > mintsWei || cap !== undefined ? floatWei : mintsWei;
	return {
		maxFeePerGasWei,
		quotedGasPriceWei,
		mintGas,
		perMintWei,
		l1FeePerTxWei,
		deployWei,
		fundingWei,
		sweepWei,
		mintsWei,
		consumedWei,
		walletTargetWei,
		lowWalletTargetWei,
		floatWei,
		requiredTreasuryWei: fixedWei + mintCapitalWei,
	};
}
