import { afterEach, expect, it } from "vitest";
import { type AnvilNode, createCannon, fundedWallets, startAnvil } from "./helpers.js";

let node: AnvilNode | undefined;
afterEach(async () => {
	await node?.stop();
	node = undefined;
});

it("emits no MaxListenersExceededWarning with maxInFlight 200", async () => {
	node = await startAnvil("none");
	const [wallet] = await fundedWallets(node.url, 1);
	const warnings: Error[] = [];
	const onWarning = (warning: Error) => {
		if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
	};
	process.on("warning", onWarning);
	const cannon = createCannon(node.url, [wallet!], { maxInFlight: 200 });
	try {
		await cannon.init();
		await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				cannon.send({ to: wallet!.address, value: BigInt(index), gas: 21_000n }),
			),
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(warnings).toEqual([]);
	} finally {
		process.off("warning", onWarning);
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 10_000);
