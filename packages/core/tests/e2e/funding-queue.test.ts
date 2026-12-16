import { expect, it } from "vitest";
import { autoFund } from "../../src/index.js";
import {
	createCannon,
	deployCounter,
	E2EFailureError,
	fundedWallets,
	nonce,
	rpc,
	startAnvil,
} from "./helpers.js";

it("tops up a wallet too poor to estimate at the quoted fee cap", async () => {
	const node = await startAnvil("auto");
	const contract = await deployCounter(node.url);
	const [execution, treasury] = await fundedWallets(node.url, 2);
	if (!execution || !treasury) throw new E2EFailureError("Funded wallets missing");
	await rpc(node.url, "anvil_setBalance", [execution.address, "0x3d0900000000"]);
	const cannon = createCannon(node.url, [execution], {
		treasury,
		maintenanceSlots: 1,
		trackingTimeoutMs: 20_000,
		waitTimeoutMs: 20_000,
	});
	cannon.use(autoFund, { refundAmountWei: 10n ** 17n, minTopUpWei: 10n ** 16n });
	try {
		const event = await cannon.sendAndWait({ to: contract, data: "0x1249c58b" });
		expect(event.finality.receipt.status).toBe(1);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 30_000);

it("funds a zero-balance wallet before two concurrent same-wallet nonces can send", async () => {
	const node = await startAnvil("auto");
	const [execution, treasury] = await fundedWallets(node.url, 2);
	if (!execution || !treasury) throw new E2EFailureError("Funded wallets missing");
	await rpc(node.url, "anvil_setBalance", [execution.address, "0x0"]);
	const cannon = createCannon(node.url, [execution], {
		treasury,
		maxInFlight: 2,
		maxTrackedOperations: 2,
		maintenanceSlots: 1,
		trackingTimeoutMs: 20_000,
		waitTimeoutMs: 20_000,
	});
	cannon.use(autoFund, { refundAmountWei: 10n ** 17n, minTopUpWei: 10n ** 16n });
	try {
		const [first, second] = await Promise.all([
			cannon.send(
				{ to: execution.address, value: 0n, gas: 21_000n },
				{ wallet: execution.address },
			),
			cannon.send(
				{ to: execution.address, value: 0n, gas: 21_000n },
				{ wallet: execution.address },
			),
		]);
		expect([first.nonce, second.nonce]).toEqual([0, 1]);
		const [firstFinal, secondFinal] = await Promise.all([
			cannon.waitForConfirmation(first),
			cannon.waitForConfirmation(second),
		]);
		expect(firstFinal.finality.receipt.status).toBe(1);
		expect(secondFinal.finality.receipt.status).toBe(1);
		expect(await nonce(node.url, execution.address)).toBe(2);
	} finally {
		await cannon.close({ mode: "cancel" });
		await node.stop();
	}
}, 30_000);
