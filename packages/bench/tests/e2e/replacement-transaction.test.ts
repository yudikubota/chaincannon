import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedReplacementEvent as ReplacementEvent,
} from "@chaincannon/core/advanced";

import { expect, it } from "vitest";
import {
	createCannon,
	deployCounter,
	fundedWallets,
	nonce,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";

const MINT = "0x1249c58b";
const TOTAL_SUPPLY = "0x18160ddd";

it("replaces a pending transaction at the same nonce and confirms the operation once", async () => {
	const node = await startAnvil("auto");
	try {
		const contract = await deployCounter(node.url);
		await rpc(node.url, "evm_setAutomine", [false]);
		const [wallet] = await fundedWallets(node.url, 1);
		if (!wallet) return expect.fail("Expected a funded wallet");
		const cannon = createCannon(node.url, [wallet], {
			feeQuoteTtlMs: 1,
			replacement: { afterMs: 250, repairIntervalMs: 100, maxReplacements: 5 },
		});
		const replacements: ReplacementEvent[] = [];
		const confirmations: FinalReceiptEvent[] = [];
		cannon.on("replaced", (event) => {
			if (event.reason === "fee-bump") replacements.push(event);
		});
		cannon.on("confirmed", (event) => confirmations.push(event));
		try {
			const ref = await cannon.send({ to: contract, data: MINT, gas: 100_000n });
			const initial = cannon.getOperation(ref.operationId)?.attempts[0]?.fees;
			if (initial?.type !== "eip1559") return expect.fail("Expected EIP-1559 fees");
			const raisedBaseFee = initial.maxFeePerGas * 4n;
			await rpc(node.url, "anvil_setNextBlockBaseFeePerGas", [`0x${raisedBaseFee.toString(16)}`]);
			await rpc(node.url, "evm_mine");
			expect(await nonce(node.url, wallet.address)).toBe(ref.nonce);
			await until(() => replacements.length > 0);
			const replacement = replacements[0];
			if (!replacement) return expect.fail("Expected a fee bump replacement");
			expect(replacement.operationId).toBe(ref.operationId);
			expect(replacement.ref.nonce).toBe(ref.nonce);
			expect(replacement.previousHash).toBe(ref.hashes[0]);
			expect(replacement.hash).not.toBe(ref.hashes[0]);
			await until(
				async () =>
					(await rpc<{ hash: string } | null>(node.url, "eth_getTransactionByHash", [
						replacement.hash,
					])) !== null,
			);
			await rpc(node.url, "evm_mine");
			const final = await cannon.waitForConfirmation(ref);
			expect(final.hash).toBe(replacement.hash);
			expect(final.ref.nonce).toBe(ref.nonce);
			expect(confirmations).toHaveLength(1);
			expect(await nonce(node.url, wallet.address)).toBe(ref.nonce + 1);
			expect(
				BigInt(
					await rpc<string>(node.url, "eth_call", [{ to: contract, data: TOTAL_SUPPLY }, "latest"]),
				),
			).toBe(1n);
		} finally {
			await cannon.close({ mode: "cancel" });
		}
	} finally {
		await node.stop();
	}
}, 25_000);
