import { expect, it } from "vitest";
import { autoFund } from "../../src/index.js";
import {
	createCannon,
	deployCounter,
	E2EFailureError,
	fundedWallets,
	rpc,
	startAnvil,
	until,
} from "./helpers.js";

it("tops up a wallet that afforded the original but not the bumped replacement", async () => {
	const node = await startAnvil("auto");
	const contract = await deployCounter(node.url);
	await rpc(node.url, "evm_setAutomine", [false]);
	const [execution, treasury] = await fundedWallets(node.url, 2);
	if (!execution || !treasury) throw new E2EFailureError("Funded wallets missing");
	const cannon = createCannon(node.url, [execution], {
		treasury,
		maintenanceSlots: 1,
		feeQuoteTtlMs: 1,
		trackingTimeoutMs: 20_000,
		waitTimeoutMs: 20_000,
		replacement: { afterMs: 250, repairIntervalMs: 100, maxReplacements: 5 },
	});
	cannon.use(autoFund, { refundAmountWei: 10n ** 17n, minTopUpWei: 10n ** 16n });
	let replaced = 0;
	cannon.on("replaced", () => {
		replaced++;
	});
	try {
		const ref = await cannon.send({ to: contract, data: "0x1249c58b", gas: 100_000n });
		const initial = cannon.getOperation(ref.operationId)?.attempts[0]?.fees;
		if (initial?.type !== "eip1559") return expect.fail("Expected EIP-1559 fees");
		const affordable = (initial.maxFeePerGas * 100_000n * 105n) / 100n;
		await rpc(node.url, "anvil_setBalance", [execution.address, `0x${affordable.toString(16)}`]);
		const raised = initial.maxFeePerGas * 4n;
		await rpc(node.url, "anvil_setNextBlockBaseFeePerGas", [`0x${raised.toString(16)}`]);
		await rpc(node.url, "evm_mine");
		await until(() => replaced > 0, 15_000);
		const mining = setInterval(() => void rpc(node.url, "evm_mine"), 200);
		const final = await cannon.waitForConfirmation(ref).finally(() => clearInterval(mining));
		const balance = BigInt(
			await rpc<string>(node.url, "eth_getBalance", [execution.address, "latest"]),
		);
		expect(balance).toBeGreaterThan(10n ** 16n);
		expect(final.finality.receipt.status).toBe(1);
		expect(final.hash).not.toBe(ref.hashes[0]);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 40_000);
