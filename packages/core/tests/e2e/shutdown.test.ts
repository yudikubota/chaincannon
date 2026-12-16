import { expect, it } from "vitest";
import { SubmissionUnknownError } from "../../src/index.js";
import { createCannon, fundedWallets, nonce, rpc, startAnvil, until } from "./helpers.js";
import { concurrentFirstUse } from "./proxy-helpers.js";

it("cancel returns every unresolved operation and settles waits without unhandled rejections", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const unhandled: unknown[] = [];
	const listener = (error: unknown) => {
		unhandled.push(error);
	};
	process.on("unhandledRejection", listener);
	const cannon = createCannon(node.url, [wallet!], { maxInFlight: 8 });
	try {
		const refs = await Promise.all(
			Array.from({ length: 6 }, () =>
				cannon.send({ to: wallet!.address, value: 0n, gas: 21_000n }),
			),
		);
		const outcomes = Promise.allSettled(refs.map((ref) => cannon.waitForConfirmation(ref)));
		const closed = await cannon.close({ mode: "cancel", timeoutMs: 1_000 });
		expect(closed.complete).toBe(false);
		expect(closed.unresolved.map((entry) => entry.ref.operationId).sort()).toEqual(
			refs.map((ref) => ref.operationId).sort(),
		);
		for (const result of await outcomes) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected")
				expect(result.reason).toBeInstanceOf(SubmissionUnknownError);
		}
		expect(unhandled).toEqual([]);
		await rpc(node.url, "evm_mine");
		expect(await nonce(node.url, wallet!.address)).toBe(6);
		const resumed = createCannon(node.url, [wallet!]);
		try {
			const next = await resumed.send({ to: wallet!.address, value: 0n, gas: 21_000n });
			expect(next.nonce).toBe(6);
			await rpc(node.url, "evm_mine");
			expect((await resumed.waitForConfirmation(next)).finality.receipt.status).toBe(1);
			expect(await nonce(node.url, wallet!.address)).toBe(7);
		} finally {
			await resumed.close({ mode: "cancel" });
		}
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", listener);
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 12_000);

it("drain waits for mining and returns an empty recovery manifest", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!]);
	try {
		const ref = await cannon.send({ to: wallet!.address, gas: 21_000n });
		let settled = false;
		const closing = cannon.close({ mode: "drain", timeoutMs: 5_000 }).then((result) => {
			settled = true;
			return result;
		});
		expect(settled).toBe(false);
		await rpc(node.url, "evm_mine");
		const result = await closing;
		expect(result).toMatchObject({ complete: true, unresolved: [], cleanupErrors: [] });
		expect(cannon.getOperation(ref.operationId)?.phase).toBe("final");
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 12_000);

it("drain times out with unresolved hashes while blocking new sends", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!]);
	try {
		const ref = await cannon.send({ to: wallet!.address, gas: 21_000n });
		const closing = cannon.close({ mode: "drain", timeoutMs: 150 });
		await expect(cannon.send({ to: wallet!.address })).rejects.toMatchObject({
			outcome: "not-submitted",
			category: "shutdown",
		});
		const result = await closing;
		expect(result.complete).toBe(false);
		expect(result.unresolved[0]?.ref.hashes).toEqual(ref.hashes);
		await until(() => cannon.state === "closed");
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 12_000);

it("allocates distinct nonces during concurrent first-use sends", async () => {
	const node = await startAnvil("none");
	try {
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
	} finally {
		await node.stop();
	}
}, 12_000);
