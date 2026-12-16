import { afterEach, expect, it } from "vitest";
import type { FinalReceiptEvent } from "../../src/index.js";
import {
	type AnvilNode,
	createCannon,
	fundedWallets,
	nonce,
	receipt,
	startAnvil,
	until,
} from "./helpers.js";
import { concurrentFirstUse } from "./proxy-helpers.js";

let node: AnvilNode | undefined;
afterEach(async () => {
	await node?.stop();
	node = undefined;
});

it("confirms 1000 sends across four wallets without duplicate hashes or nonce gaps", async () => {
	node = await startAnvil();
	const wallets = await fundedWallets(node.url, 4);
	const confirmed = new Map<string, FinalReceiptEvent>();
	const assignments = new Map<string, { wallet: string; nonce: number }>();
	const cannon = createCannon(node.url, wallets, {
		maxInFlight: 200,
		confirmationPollIntervalMs: 100,
		trackingTimeoutMs: 25_000,
	});
	cannon.on("submitted", (event) => {
		assignments.set(event.hash, { wallet: event.ref.wallet, nonce: event.ref.nonce });
	});
	cannon.on("confirmed", (event) => {
		confirmed.set(event.hash, event);
	});
	try {
		await cannon.init();
		const refs = await Promise.all(
			Array.from({ length: 1000 }, () =>
				cannon.send({ to: wallets[0]!.address, value: 0n, gas: 21_000n }),
			),
		);
		await until(() => confirmed.size === 1000, 35_000);
		const hashes = refs.map((ref) => ref.hashes[0]);
		expect(new Set(hashes).size).toBe(1000);
		expect(assignments.size).toBe(1000);
		for (const hash of hashes) {
			expect(confirmed.get(hash)?.finality.receipt.status).toBe(1);
			expect((await receipt(node.url, hash))?.status).toBe("0x1");
		}
		for (const wallet of wallets) {
			const used = [...assignments.values()]
				.filter((entry) => entry.wallet === wallet.address)
				.map((entry) => entry.nonce)
				.sort((a, b) => a - b);
			expect(used.length).toBeGreaterThan(0);
			// Least-busy selection follows measured gate hold time, so the split is near even, not exact.
			expect(used.length).toBeGreaterThanOrEqual(150);
			expect(used.length).toBeLessThanOrEqual(400);
			expect(used).toEqual(Array.from({ length: used.length }, (_, index) => index));
			expect(await nonce(node.url, wallet.address)).toBe(used.length);
		}
	} finally {
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 55_000);

it("allocates distinct nonces on the first concurrent volume sends", async () => {
	node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const result = await concurrentFirstUse(node.url, wallet!, {
		to: wallet!.address,
		value: 0n,
		gas: 21_000n,
	});
	expect(result.settled.every((entry) => entry.status === "fulfilled")).toBe(true);
	expect(result.distinct).toBe(2);
	expect(result.pendingNonce).toBe(2);
	expect(result.pendingInitializationReads).toBe(1);
}, 10_000);
