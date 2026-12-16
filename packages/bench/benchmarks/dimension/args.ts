import { type Address, isAddress, parseEther } from "viem";
import { DimensionConfigError } from "./errors.js";
import { MIN_SUCCESS_RATE_BPS } from "./success-rate.js";

export interface DimensionArgs {
	readonly chain: string;
	readonly mainnet: boolean;
	readonly maxSpendWei?: bigint;
	readonly counter?: Address;
	readonly sweepOnly: boolean;
	readonly skipSweep: boolean;
	readonly noChaos: boolean;
	readonly noLowWallet: boolean;
	readonly mints?: number;
	readonly tps?: number;
	readonly wallets: number;
	readonly chaosSeconds: number;
	readonly maxInFlight: number;
	/** Required confirmed share in basis points; `--min-success 95` means 9_500n. */
	readonly minSuccessBps: bigint;
}

const BOOLEAN_FLAGS = new Set(["--mainnet", "--sweep", "--no-sweep", "--no-chaos", "--no-low-wallet"]);
const VALUE_FLAGS = new Set([
	"--chain",
	"--max-spend",
	"--counter",
	"--mints",
	"--tps",
	"--wallets",
	"--chaos-seconds",
	"--max-in-flight",
	"--min-success",
]);

export const DIMENSION_USAGE =
	"Usage: pnpm -C packages/bench dimension --chain <name> [--mainnet --max-spend <ether>] " +
	"[--counter 0x..] [--sweep] [--no-sweep] [--no-chaos] [--no-low-wallet] [--mints N] [--tps N] [--wallets N] " +
	"[--chaos-seconds N] [--max-in-flight N] [--min-success PERCENT]";

export function parseDimensionArgs(argv: readonly string[]): DimensionArgs {
	const flags = new Set<string>();
	const values = new Map<string, string>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (BOOLEAN_FLAGS.has(arg)) {
			flags.add(arg);
			continue;
		}
		if (!VALUE_FLAGS.has(arg)) throw new DimensionConfigError(arg);
		const value = argv[++i];
		if (value === undefined || value.startsWith("--")) throw new DimensionConfigError(arg);
		values.set(arg, value);
	}
	const chain = values.get("--chain");
	if (!chain) throw new DimensionConfigError("--chain");
	return {
		chain,
		mainnet: flags.has("--mainnet"),
		maxSpendWei: parseEtherFlag(values.get("--max-spend")),
		counter: parseAddressFlag(values.get("--counter")),
		sweepOnly: flags.has("--sweep"),
		skipSweep: flags.has("--no-sweep"),
		noChaos: flags.has("--no-chaos"),
		noLowWallet: flags.has("--no-low-wallet"),
		mints: parseCount("--mints", values.get("--mints")),
		tps: parseCount("--tps", values.get("--tps")),
		wallets: parseCount("--wallets", values.get("--wallets")) ?? 10,
		chaosSeconds: parseCount("--chaos-seconds", values.get("--chaos-seconds")) ?? 60,
		maxInFlight: parseCount("--max-in-flight", values.get("--max-in-flight")) ?? 500,
		minSuccessBps: parsePercentBps(values.get("--min-success")) ?? MIN_SUCCESS_RATE_BPS,
	};
}

function parseCount(flag: string, raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) throw new DimensionConfigError(flag);
	return value;
}

function parsePercentBps(raw: string | undefined): bigint | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new DimensionConfigError("--min-success");
	const bps = BigInt(Math.round(Number(raw) * 100));
	if (bps <= 0n || bps > 10_000n) throw new DimensionConfigError("--min-success");
	return bps;
}

function parseEtherFlag(raw: string | undefined): bigint | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+(\.\d+)?$/.test(raw)) throw new DimensionConfigError("--max-spend");
	const wei = parseEther(raw);
	if (wei <= 0n) throw new DimensionConfigError("--max-spend");
	return wei;
}

function parseAddressFlag(raw: string | undefined): Address | undefined {
	if (raw === undefined) return undefined;
	if (!isAddress(raw)) throw new DimensionConfigError("--counter");
	return raw;
}
