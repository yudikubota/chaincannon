import { afterEach, expect, it } from "vitest";
import type { SubmissionRef } from "../../src/index.js";
import {
	type AnvilNode,
	createCannon,
	deployCounter,
	fundedWallets,
	nonce,
	receipt,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";
import { type RpcProxy, startRpcProxy } from "./proxy-helpers.js";

const MINT = "0x1249c58b";
const TOTAL_SUPPLY = "0x18160ddd";
let node: AnvilNode | undefined;
let proxy: RpcProxy | undefined;
afterEach(async () => {
	await proxy?.stop();
	proxy = undefined;
	await node?.stop();
	node = undefined;
});

it("sends exactly once after its active RPC dies mid-run", async () => {
	node = await startAnvil();
	const [wallet] = await fundedWallets(node.url, 1);
	proxy = await startRpcProxy(node.url);
	const cannon = createCannon([proxy.url, node.url], [wallet!], {
		confirmationPollIntervalMs: 100,
		rpcTimeoutMs: 250,
		broadcastRetry: { initialBackoffMs: 10, maxBackoffMs: 30, timeoutMs: 3_000 },
	});
	try {
		const first = await cannon.send({ to: wallet!.address, value: 0n, gas: 21_000n });
		await until(async () => (await receipt(node!.url, first.hashes[0]))?.status === "0x1");
		expect(proxy.methods).toContain("eth_sendRawTransaction");
		await proxy.stop();
		const originalFetch = globalThis.fetch;
		let deadAttempts = 0;
		globalThis.fetch = (input, init) => {
			if (String(input) === proxy!.url) deadAttempts++;
			return originalFetch(input, init);
		};
		let outcomes: PromiseSettledResult<SubmissionRef>[];
		try {
			outcomes = await Promise.allSettled(
				Array.from({ length: 4 }, (_, index) =>
					cannon.send({ to: wallet!.address, value: BigInt(index + 1), gas: 21_000n }),
				),
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
		expect(deadAttempts).toBeGreaterThan(0);
		expect(outcomes.every((entry) => entry.status === "fulfilled")).toBe(true);
		const hashes = [
			first.hashes[0],
			...outcomes.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value.hashes[0]] : [])),
		];
		await until(async () => (await nonce(node!.url, wallet!.address)) === 5);
		expect(new Set(hashes).size).toBe(5);
		for (const hash of hashes) expect((await receipt(node.url, hash))?.status).toBe("0x1");
	} finally {
		await cannon.close({ mode: "cancel" });
	}
}, 12_000);

it("treats an accepted broadcast with a lost response as one logical mint", async () => {
	node = await startAnvil();
	const contract = await deployCounter(node.url);
	const [wallet] = await fundedWallets(node.url, 1);
	proxy = await startRpcProxy(node.url, "ambiguous-first-broadcast");
	const cannon = createCannon([proxy.url, node.url], [wallet!], {
		rpcTimeoutMs: 200,
		confirmationPollIntervalMs: 100,
		broadcastRetry: { initialBackoffMs: 10, maxBackoffMs: 30, timeoutMs: 3_000 },
	});
	try {
		const outcome = await Promise.allSettled([
			cannon.send({ to: contract, data: MINT, gas: 100_000n }),
		]);
		await until(
			async () =>
				BigInt(
					await rpc<string>(node!.url, "eth_call", [
						{ to: contract, data: TOTAL_SUPPLY },
						"latest",
					]),
				) === 1n,
		);
		expect(proxy.broadcastHashes).toHaveLength(1);
		expect(await nonce(node.url, wallet!.address)).toBe(1);
		expect(outcome[0]?.status).toBe("fulfilled");
	} finally {
		await cannon.close({ mode: "cancel" });
	}
}, 12_000);
