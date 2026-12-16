import { expect, it } from "vitest";
import { createCannon, fundedWallets, nonce, rpc, startAnvil, until } from "./helpers.js";

it("releases active capacity on quarantine while retaining the affected wallet nonce", async () => {
	const node = await startAnvil("none");
	const wallets = await fundedWallets(node.url, 2);
	const cannon = createCannon(node.url, wallets, {
		maxInFlight: 3,
		trackingTimeoutMs: 1_000,
		replacement: { afterMs: 30_000, repairIntervalMs: 100 },
	});
	try {
		const initial = await Promise.all(
			Array.from({ length: 3 }, (_, index) =>
				cannon.send(
					{ to: wallets[0]!.address, value: BigInt(index), gas: 21_000n },
					{ wallet: wallets[0]!.address },
				),
			),
		);
		expect(await nonce(node.url, wallets[0]!.address, "pending")).toBe(3);
		let fourthSettled = false;
		const fourth = cannon
			.send({ to: wallets[1]!.address, value: 0n, gas: 21_000n }, { wallet: wallets[1]!.address })
			.then((ref) => {
				fourthSettled = true;
				return ref;
			});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(fourthSettled).toBe(false);
		expect(await nonce(node.url, wallets[1]!.address, "pending")).toBe(0);
		for (const item of initial)
			expect(cannon.getOperation(item.operationId)?.phase).toBe("broadcast");
		await rpc(node.url, "anvil_dropAllTransactions");
		expect(await nonce(node.url, wallets[0]!.address, "pending")).toBe(0);
		for (const item of initial)
			expect(await rpc(node.url, "eth_getTransactionByHash", [item.hashes[0]])).toBeNull();
		await until(() => fourthSettled, 3_000);
		const ref = await fourth;
		expect(ref.nonce).toBe(0);
		expect(ref.wallet).toBe(wallets[1]!.address);
		await until(() =>
			initial.every((item) => cannon.getOperation(item.operationId)?.phase === "dropped"),
		);
		for (const item of initial)
			expect(cannon.getOperation(item.operationId)?.phase).toBe("dropped");
		const closed = await cannon.close({ mode: "cancel" });
		expect(closed.unresolved).toHaveLength(4);
		expect(new Set(closed.unresolved.map((item) => item.ref.operationId)).size).toBe(4);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 8_000);
