import { expect, it } from "vitest";
import type { FinalReceiptEvent } from "../../src/index.js";
import { createCannon, fundedWallets, startAnvil, until } from "./helpers.js";

it("confirms a sequential loop of 100 self-transfers through public events", async () => {
	const node = await startAnvil();
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!]);
	const confirmed: FinalReceiptEvent[] = [];
	cannon.on("confirmed", (event) => {
		confirmed.push(event);
	});
	try {
		const hashes: string[] = [];
		for (let index = 0; index < 100; index++) {
			const ref = await cannon.send({ to: wallet!.address, value: 0n, gas: 21_000n });
			hashes.push(ref.hashes[0]);
		}
		await until(() => confirmed.length === 100);
		expect(new Set(hashes).size).toBe(100);
		for (const event of confirmed) {
			expect(event.finality.receipt.status).toBe(1);
			expect(event.finality.receipt.blockNumber).toBeGreaterThan(0);
			expect(hashes).toContain(event.hash);
		}
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 20_000);
