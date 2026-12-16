import { SubmissionFailedError, TransactionRevertedError } from "@chaincannon/core";
import type {
	AdvancedFinalReceiptEvent as FinalReceiptEvent,
	AdvancedSubmittedEvent as SubmittedEvent,
} from "@chaincannon/core/advanced";
import { expect, it } from "vitest";
import { createCannon, deployCounter, fundedWallets, nonce, rpc, startAnvil } from "./helpers.js";

const MINT = "0x1249c58b";
const FAIL = "0xa9cc4718";
const TOTAL_SUPPLY = "0x18160ddd";

it("records a reverted receipt and uses the next nonce for a successful send", async () => {
	const node = await startAnvil();
	try {
		const contract = await deployCounter(node.url);
		const [wallet] = await fundedWallets(node.url, 1);
		if (!wallet) return expect.fail("Expected a funded wallet");
		const cannon = createCannon(node.url, [wallet]);
		const reverted: FinalReceiptEvent[] = [];
		const confirmed: FinalReceiptEvent[] = [];
		cannon.on("reverted", (event) => reverted.push(event));
		cannon.on("confirmed", (event) => confirmed.push(event));
		try {
			let failure: unknown;
			try {
				await cannon.sendAndWait({ to: contract, data: FAIL, gas: 100_000n });
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(TransactionRevertedError);
			if (!(failure instanceof TransactionRevertedError)) return;
			expect(failure.finality.receipt.status).toBe(0);
			expect(reverted).toHaveLength(1);
			expect(reverted[0]?.operationId).toBe(failure.ref.operationId);

			const success = await cannon.sendAndWait({ to: contract, data: MINT, gas: 100_000n });
			expect(success.finality.receipt.status).toBe(1);
			expect(success.ref.nonce).toBe(failure.ref.nonce + 1);
			expect(confirmed).toHaveLength(1);
			expect(await nonce(node.url, wallet.address)).toBe(success.ref.nonce + 1);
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

it("rejects a reverting gas estimate without broadcasting or consuming a nonce", async () => {
	const node = await startAnvil("auto");
	try {
		const contract = await deployCounter(node.url);
		const [wallet] = await fundedWallets(node.url, 1);
		if (!wallet) return expect.fail("Expected a funded wallet");
		const cannon = createCannon(node.url, [wallet]);
		const submitted: SubmittedEvent[] = [];
		cannon.on("submitted", (event) => submitted.push(event));
		try {
			const before = await nonce(node.url, wallet.address);
			let failure: unknown;
			try {
				await cannon.send({ to: contract, data: FAIL });
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(SubmissionFailedError);
			if (!(failure instanceof SubmissionFailedError)) return;
			expect(failure.category).toBe("estimation");
			expect(submitted).toHaveLength(0);
			expect(await nonce(node.url, wallet.address)).toBe(before);
		} finally {
			await cannon.close({ mode: "cancel" });
		}
	} finally {
		await node.stop();
	}
}, 25_000);
