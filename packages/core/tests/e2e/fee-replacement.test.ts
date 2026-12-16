import { expect, it } from "vitest";
import type { ReplacementEvent } from "../../src/index.js";
import {
	createCannon,
	deployCounter,
	fundedWallets,
	nonce,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";

it("bumps the same nonce beyond twice its original fee when Anvil's base fee rises", async () => {
	const node = await startAnvil("auto");
	const contract = await deployCounter(node.url);
	await rpc(node.url, "evm_setAutomine", [false]);
	const [wallet] = await fundedWallets(node.url, 1);
	const cannon = createCannon(node.url, [wallet!], {
		feeQuoteTtlMs: 1,
		replacement: { afterMs: 250, repairIntervalMs: 100, maxReplacements: 5 },
	});
	const replacements: ReplacementEvent[] = [];
	cannon.on("replaced", (event) => {
		if (event.reason === "fee-bump") replacements.push(event);
	});
	try {
		const ref = await cannon.send({ to: contract, data: "0x1249c58b", gas: 100_000n });
		const initial = cannon.getOperation(ref.operationId)?.attempts[0]?.fees;
		expect(initial?.type).toBe("eip1559");
		if (initial?.type !== "eip1559") return expect.fail("Expected EIP-1559 fees");
		const raised = initial.maxFeePerGas * 4n;
		await rpc(node.url, "anvil_setNextBlockBaseFeePerGas", [`0x${raised.toString(16)}`]);
		await rpc(node.url, "evm_mine");
		expect(await nonce(node.url, wallet!.address)).toBe(0);
		await until(() => replacements.length > 0);
		const replacement = replacements[0]!;
		expect(replacement.operationId).toBe(ref.operationId);
		expect(replacement.ref.nonce).toBe(ref.nonce);
		expect(replacement.previousHash).toBe(ref.hashes[0]);
		expect(replacement.hash).not.toBe(ref.hashes[0]);
		const fees = cannon
			.getOperation(ref.operationId)
			?.attempts.find((attempt) => attempt.hash === replacement.hash)?.fees;
		expect(fees?.type).toBe("eip1559");
		if (fees?.type !== "eip1559") return expect.fail("Expected replacement EIP-1559 fees");
		expect(fees.maxFeePerGas).toBeGreaterThan(initial.maxFeePerGas * 2n);
		await until(
			async () =>
				(await rpc<{ hash: string } | null>(node.url, "eth_getTransactionByHash", [
					replacement.hash,
				])) !== null,
		);
		await rpc(node.url, "evm_mine");
		const final = await cannon.waitForConfirmation(ref);
		expect(final.ref.nonce).toBe(0);
		expect(final.hash).toBe(replacement.hash);
		expect(await nonce(node.url, wallet!.address)).toBe(1);
		expect(
			BigInt(
				await rpc<string>(node.url, "eth_call", [{ to: contract, data: "0x18160ddd" }, "latest"]),
			),
		).toBe(1n);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 15_000);
