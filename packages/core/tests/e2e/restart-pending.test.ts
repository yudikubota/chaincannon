import { expect, it } from "vitest";
import { DefaultRpcExecutor } from "../../src/advanced.js";
import { UnreconciledWalletError } from "../../src/index.js";
import {
	createAdvancedCannon,
	createCannon,
	fundedWallets,
	nonce,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";

it("rejects startup pending work, then waits for the previous owner's transactions before allocating", async () => {
	const node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const first = createCannon(node.url, [wallet!]);
	const oldRefs = [];
	try {
		for (let index = 0; index < 3; index++)
			oldRefs.push(await first.send({ to: wallet!.address, value: BigInt(index), gas: 21_000n }));
		expect(await nonce(node.url, wallet!.address, "pending")).toBe(3);
		const manifest = await first.close({ mode: "cancel" });
		expect(manifest.unresolved).toHaveLength(3);
		const refusing = createCannon(node.url, [wallet!], { startupPending: "error" });
		await expect(refusing.init()).rejects.toBeInstanceOf(UnreconciledWalletError);
		await refusing.close({ mode: "cancel" });
		let pendingGapReads = 0;
		let observedLatestZero = false;
		const second = createAdvancedCannon(node.url, [wallet!], {
			startupPending: "wait",
			trackingTimeoutMs: 5_000,
			components: {
				rpc: (options) => {
					const executor = new DefaultRpcExecutor(options);
					const read = executor.read.bind(executor);
					executor.read = async (input) => {
						const result = await read(input);
						if (input.method !== "eth_getTransactionCount") return result;
						if (input.params[1] === "pending" && result.value === 3) pendingGapReads++;
						if (input.params[1] === "latest" && result.value === 0) observedLatestZero = true;
						return result;
					};
					return executor;
				},
			},
		});
		try {
			let initialized = false;
			const initializing = second.init().then(() => {
				initialized = true;
			});
			await until(() => pendingGapReads >= 2 && observedLatestZero, 3_000);
			expect(initialized).toBe(false);
			expect(second.state).toBe("initializing");
			await rpc(node.url, "evm_mine");
			await initializing;
			for (const ref of oldRefs)
				expect((await second.waitForConfirmation(ref)).finality.receipt.status).toBe(1);
			const next = await second.send({ to: wallet!.address, value: 3n, gas: 21_000n });
			expect(next.nonce).toBe(3);
			expect(new Set([...oldRefs, next].flatMap((ref) => ref.hashes)).size).toBe(4);
			await rpc(node.url, "evm_mine");
			await second.waitForConfirmation(next);
			expect(await nonce(node.url, wallet!.address)).toBe(4);
		} finally {
			await second.close({ mode: "cancel" });
		}
	} finally {
		await first.close({ mode: "cancel" });
		await node.stop();
	}
}, 15_000);
