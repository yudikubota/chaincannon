import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	type Address,
	encodeFunctionData,
	type Hex,
	isHex,
	parseAbi,
	toEventSelector,
	type TransactionReceipt,
} from "viem";
import type { Account } from "viem/accounts";
import { ContractArtifactError, ContractDeployError } from "./errors.js";
import type { ReadPool } from "./read-pool.js";

const execFileAsync = promisify(execFile);

export const COUNTER_ABI = parseAbi([
	"function mint(uint256 id)",
	"function totalSupply() view returns (uint256)",
	"function mintCount(uint256) view returns (uint256)",
	"event Minted(uint256 indexed id, address indexed minter)",
]);

export const MINTED_TOPIC = toEventSelector("Minted(uint256,address)");

// The soak test already owns this contract; forge compiles it on demand.
const SOURCE_ROOT = resolve(import.meta.dirname, "../../../core/tests/manual");

export function encodeMint(id: bigint): Hex {
	return encodeFunctionData({ abi: COUNTER_ABI, functionName: "mint", args: [id] });
}

/** 64-bit random base shifted left 24 bits: unique per run, up to 16M ids per run. */
export function newIdBase(): bigint {
	return BigInt(`0x${randomBytes(8).toString("hex")}`) << 24n;
}

export async function buildCounterBytecode(): Promise<Hex> {
	const scratch = await mkdtemp(join(tmpdir(), "chaincannon-dimension-"));
	try {
		const bytecode = await runForgeInspect(scratch);
		if (!isHex(bytecode) || bytecode.length < 10) throw new ContractArtifactError("empty-bytecode");
		return bytecode;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

async function runForgeInspect(scratch: string): Promise<string> {
	try {
		const { stdout } = await execFileAsync("forge", [
			"inspect",
			"SoakMintCounter.sol:SoakMintCounter",
			"bytecode",
			"--root",
			SOURCE_ROOT,
			"--contracts",
			".",
			"--out",
			join(scratch, "out"),
			"--cache-path",
			join(scratch, "cache"),
		]);
		return stdout.trim();
	} catch {
		throw new ContractArtifactError("forge-failed");
	}
}

export interface DeployedCounter {
	readonly address: Address;
	readonly receipt: TransactionReceipt;
}

export async function deployCounter(pool: ReadPool, deployer: Account): Promise<DeployedCounter> {
	const data = await buildCounterBytecode();
	const hash = await pool.send(deployer, { data });
	const receipt = await pool.read("waitForTransactionReceipt", (client) =>
		client.waitForTransactionReceipt({ hash, timeout: 180_000 }),
	);
	if (receipt.status !== "success") throw new ContractDeployError("reverted");
	if (!receipt.contractAddress) throw new ContractDeployError("no-address");
	return { address: receipt.contractAddress, receipt };
}

export async function assertCounterHasCode(pool: ReadPool, address: Address): Promise<void> {
	const code = await pool.read("getCode", (client) => client.getCode({ address }));
	if (!code || code === "0x") throw new ContractDeployError("no-code-at-address");
}

export function readTotalSupply(
	pool: ReadPool,
	counter: Address,
	blockNumber?: bigint,
): Promise<bigint> {
	return pool.read("totalSupply", (client) =>
		client.readContract({
			address: counter,
			abi: COUNTER_ABI,
			functionName: "totalSupply",
			blockNumber,
		}),
	);
}
