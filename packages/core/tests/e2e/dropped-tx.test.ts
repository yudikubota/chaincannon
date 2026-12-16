import { expect, it } from "vitest";
import { createCannon, fundedWallets, nonce, rpc, startAnvil, until } from "./helpers.js";

it("quarantines a dropped nonce, repairs it, and holds a new send until the wallet resumes", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!], {
		trackingTimeoutMs: 350,
		replacement: { afterMs: 30_000, repairIntervalMs: 100 },
	});
	const late: string[] = [];
	cannon.on("confirmed", (event) => {
		if (event.late) late.push(event.operationId);
	});
	try {
		const ref = await cannon.send(
			{ to: wallet!.address, value: 0n, gas: 21_000n },
			{ operationId: "dropped" },
		);
		expect(await rpc<string>(node.url, "anvil_dropTransaction", [ref.hashes[0]])).toBe(
			ref.hashes[0],
		);
		expect(await rpc(node.url, "eth_getTransactionByHash", [ref.hashes[0]])).toBeNull();
		expect(await nonce(node.url, wallet!.address, "pending")).toBe(0);
		const waiting = cannon.waitForConfirmation(ref, { timeoutMs: 5_000 });
		let settled = false;
		void waiting.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await until(() => cannon.getOperation(ref.operationId)?.phase === "dropped");
		expect(cannon.getOperation(ref.operationId)?.phase).toBe("dropped");
		expect(settled).toBe(false);
		let admitted = false;
		const queued = cannon.send(
			{ to: wallet!.address, value: 1n, gas: 21_000n },
			{ wallet: wallet!.address },
		);
		void queued.then(
			() => {
				admitted = true;
			},
			() => {},
		);
		await until(async () => (await nonce(node.url, wallet!.address, "pending")) === 1);
		expect(admitted).toBe(false);
		await rpc(node.url, "evm_mine");
		await until(() => late.includes(ref.operationId));
		expect((await waiting).operationId).toBe(ref.operationId);
		expect(await nonce(node.url, wallet!.address)).toBe(1);
		expect(cannon.getOperation(ref.operationId)?.ref?.nonce).toBe(0);
		const next = await queued;
		expect(next.nonce).toBe(1);
		await rpc(node.url, "evm_mine");
		expect((await cannon.waitForConfirmation(next)).finality.receipt.status).toBe(1);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 8_000);

it("reports missing confirmation as unknown without requiring stop or a new block", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!], { trackingTimeoutMs: 300 });
	try {
		const ref = await cannon.send({ to: wallet!.address, value: 0n, gas: 21_000n });
		expect(await rpc(node.url, "anvil_dropTransaction", [ref.hashes[0]])).toBe(ref.hashes[0]);
		expect(await rpc(node.url, "eth_getTransactionByHash", [ref.hashes[0]])).toBeNull();
		expect(await nonce(node.url, wallet!.address, "pending")).toBe(0);
		await expect(cannon.waitForConfirmation(ref, { timeoutMs: 2_000 })).rejects.toMatchObject({
			name: "SubmissionUnknownError",
			reason: "wait-timeout",
			ref: { operationId: ref.operationId, nonce: 0 },
		});
		expect(await nonce(node.url, wallet!.address)).toBe(0);
		const closed = await cannon.close({ mode: "cancel" });
		expect(closed.complete).toBe(false);
		expect(closed.unresolved[0]?.ref.operationId).toBe(ref.operationId);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 6_000);
