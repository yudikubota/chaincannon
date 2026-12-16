import { expect, it } from "vitest";
import { createCannon, fundedWallets, startAnvil } from "./helpers.js";

it("fires two runs through core and reports each operation once", async () => {
	const node = await startAnvil("auto");
	try {
		const [wallet] = await fundedWallets(node.url, 1);
		if (!wallet) return expect.fail("Expected a funded wallet");
		const cannon = createCannon(node.url, [wallet], { historyLimit: 2 });
		try {
			const first = await cannon.fire({
				transaction: () => ({ to: wallet.address, value: 1n, gas: 21_000n }),
				amount: 3,
				rate: 100,
			});
			expect(first.summary).toMatchObject({
				totalOperations: 3,
				totalSubmitted: 3,
				totalConfirmed: 3,
				totalUnresolved: 0,
			});
			expect(cannon.report()).toMatchObject({
				historyLimit: 2,
				historyTotal: 3,
				historyTruncated: 1,
			});
			const firstId = cannon.getTransactionLog()[0]?.runId;
			const second = await cannon.fire({
				transaction: () => ({ to: wallet.address, value: 1n, gas: 21_000n }),
				amount: 1,
				rate: 100,
			});
			expect(second.summary.totalOperations).toBe(1);
			expect(second.summary.totalConfirmed).toBe(1);
			expect(cannon.report()?.historyTotal).toBe(1);
			expect(cannon.getTransactionLog()[0]?.runId).not.toBe(firstId);
			const json = JSON.stringify(cannon.report(), (_key, value: unknown) =>
				typeof value === "bigint" ? value.toString() : value,
			);
			expect(json).not.toContain(node.url);
		} finally {
			await cannon.close({ mode: "cancel" });
		}
	} finally {
		await node.stop();
	}
}, 30_000);
