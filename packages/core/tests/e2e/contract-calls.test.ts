import { toFunctionSelector } from "viem";
import { afterEach, expect, it } from "vitest";
import { DefaultRpcExecutor } from "../../src/advanced.js";
import { TransactionRevertedError } from "../../src/index.js";
import {
	type AnvilNode,
	createAdvancedCannon,
	createCannon,
	deployCounter,
	fundedWallets,
	nonce,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";
import { concurrentFirstUse } from "./proxy-helpers.js";

const MINT = "0x1249c58b"; // forge inspect MintCounter.sol:MintCounter methodIdentifiers
const FAIL = "0xa9cc4718";
const TOTAL_SUPPLY = "0x18160ddd";
let node: AnvilNode | undefined;
afterEach(async () => {
	await node?.stop();
	node = undefined;
});

it("mints through send() and matches the on-chain totalSupply", async () => {
	node = await startAnvil();
	const contract = await deployCounter(node.url);
	const wallets = await fundedWallets(node.url, 2);
	const confirmed = new Set<string>();
	const cannon = createCannon(node.url, wallets, {
		confirmationPollIntervalMs: 100,
		maxInFlight: 50,
	});
	cannon.on("confirmed", (event) => {
		confirmed.add(event.hash);
	});
	try {
		await cannon.init();
		const refs = await Promise.all(
			Array.from({ length: 40 }, () => cannon.send({ to: contract, data: MINT, gas: 100_000n })),
		);
		await until(() => confirmed.size === 40);
		const hashes = refs.map((ref) => ref.hashes[0]);
		expect(new Set(hashes).size).toBe(40);
		const supply = await rpc<string>(node.url, "eth_call", [
			{ to: contract, data: TOTAL_SUPPLY },
			"latest",
		]);
		expect(BigInt(supply)).toBe(40n);
	} finally {
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 25_000);

it("mints twice when the first two sends initialize concurrently", async () => {
	node = await startAnvil("auto");
	const contract = await deployCounter(node.url);
	await rpc(node.url, "evm_setAutomine", [false]);
	const [wallet] = await fundedWallets(node.url, 1);
	const result = await concurrentFirstUse(node.url, wallet!, {
		to: contract,
		data: MINT,
		gas: 100_000n,
	});
	expect(result.settled.every((entry) => entry.status === "fulfilled")).toBe(true);
	expect(result.distinct).toBe(2);
	expect(result.pendingNonce).toBe(2);
	expect(result.pendingInitializationReads).toBe(1);
	await rpc(node.url, "evm_mine");
	expect(
		BigInt(
			await rpc<string>(node.url, "eth_call", [{ to: contract, data: TOTAL_SUPPLY }, "latest"]),
		),
	).toBe(2n);
}, 10_000);

it("reports a reverted receipt as TransactionRevertedError and advances the nonce", async () => {
	node = await startAnvil();
	const contract = await deployCounter(node.url);
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!], {
		confirmationPollIntervalMs: 100,
	});
	try {
		await expect(
			cannon.sendAndWait({ to: contract, data: FAIL, gas: 100_000n }, { waitTimeoutMs: 8_000 }),
		).rejects.toBeInstanceOf(TransactionRevertedError);
		const event = await cannon.sendAndWait(
			{ to: contract, data: MINT, gas: 100_000n },
			{ waitTimeoutMs: 8_000 },
		);
		expect(event.finality.receipt.status).toBe(1);
		expect(await nonce(node.url, wallet!.address)).toBe(2);
		expect(
			BigInt(
				await rpc<string>(node.url, "eth_call", [{ to: contract, data: TOTAL_SUPPLY }, "latest"]),
			),
		).toBe(1n);
	} finally {
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 25_000);

it("does not pause a wallet or cool its RPC after an already-minted estimate revert", async () => {
	node = await startAnvil("auto");
	const contract = await deployCounter(node.url);
	const [wallet] = await fundedWallets(node.url, 1);
	let executor: DefaultRpcExecutor | undefined;
	const cannon = createAdvancedCannon(node.url, [wallet!], {
		feeQuoteTtlMs: 1,
		components: {
			rpc: (options) => {
				executor = new DefaultRpcExecutor(options);
				return executor;
			},
		},
	});
	try {
		const request = { to: contract, data: toFunctionSelector("mintOnce()") };
		await cannon.sendAndWait(request);
		expect(await nonce(node.url, wallet!.address)).toBe(1);
		await expect(cannon.send(request)).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "estimation",
		});
		expect(executor?.health()).toEqual([
			expect.objectContaining({ state: "eligible", failures: 0 }),
		]);
		const valid = await cannon.sendAndWait({ to: contract, data: MINT });
		expect(valid.ref.nonce).toBe(1);
		expect(await nonce(node.url, wallet!.address)).toBe(2);
		expect(
			BigInt(
				await rpc<string>(node.url, "eth_call", [{ to: contract, data: TOTAL_SUPPLY }, "latest"]),
			),
		).toBe(2n);
	} finally {
		await cannon.close({ mode: "cancel" });
	}
}, 20_000);
