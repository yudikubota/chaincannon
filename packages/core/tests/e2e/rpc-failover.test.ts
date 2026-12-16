import { afterEach, expect, it } from "vitest";
import {
	type AnvilNode,
	createCannon,
	fundedWallets,
	nonce,
	startAnvil,
	until,
} from "./helpers.js";
import { concurrentFirstUse } from "./proxy-helpers.js";

let node: AnvilNode | undefined;
afterEach(async () => {
	await node?.stop();
	node = undefined;
});

it("rotates away from a closed RPC port during initialization and confirms every send", async () => {
	node = await startAnvil();
	const [wallet] = await fundedWallets(node.url, 1);
	const confirmed = new Set<string>();
	// Initialization must recover when the first configured endpoint is unavailable.
	const cannon = createCannon(["http://127.0.0.1:1", node.url], [wallet!], {
		confirmationPollIntervalMs: 100,
		rpcTimeoutMs: 250,
	});
	cannon.on("confirmed", (event) => {
		confirmed.add(event.hash);
	});
	try {
		await cannon.init();
		const refs = await Promise.all(
			Array.from({ length: 24 }, () =>
				cannon.send({ to: wallet!.address, value: 0n, gas: 21_000n }),
			),
		);
		await until(() => confirmed.size === 24);
		const hashes = refs.map((ref) => ref.hashes[0]);
		expect(new Set(hashes).size).toBe(24);
		expect(hashes.every((hash) => confirmed.has(hash))).toBe(true);
		expect(await nonce(node.url, wallet!.address)).toBe(24);
	} finally {
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 20_000);

it("keeps first-use sends distinct with two RPC endpoints", async () => {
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
