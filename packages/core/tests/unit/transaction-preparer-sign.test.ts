import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { signAndValidate } from "../../src/defaults/transaction-preparer-sign.js";
import { InvalidTransactionError, SubmissionFailedError } from "../../src/error-classes.js";
import type { WalletSigner } from "../../src/interfaces/transaction-preparer.js";
import type { PreparedTransaction } from "../../src/lifecycle-types.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const transaction: PreparedTransaction = {
	chainId: 8453,
	address: account.address,
	nonce: 4,
	to: `0x${"22".repeat(20)}`,
	value: 0n,
	data: "0x",
	gas: 21_000n,
	fees: { type: "legacy", gasPrice: 10n },
};
const control = { signal: new AbortController().signal, deadlineMs: 60_000 };

describe("signAndValidate", () => {
	it("rejects an in-place signer mutation as a typed signing failure", async () => {
		const signer: WalletSigner = {
			address: account.address,
			async sign({ transaction: received }) {
				Object.assign(received, { nonce: 5 });
				return "0x";
			},
		};
		await expect(
			signAndValidate({
				operationId: "a",
				transaction,
				signer,
				control,
				createdAtMs: 0,
				attemptIndex: 0,
			}),
		).rejects.toBeInstanceOf(SubmissionFailedError);
		expect(transaction.nonce).toBe(4);
	});

	it("validates serialized fees against a frozen nested fee snapshot", async () => {
		const signer: WalletSigner = {
			address: account.address,
			async sign({ transaction: received }) {
				const fees = received.fees;
				if (fees.type !== "legacy") throw new Error("unexpected fee type");
				expect(Reflect.set(fees, "gasPrice", 99n)).toBe(false);
				return account.signTransaction({
					chainId: received.chainId,
					nonce: received.nonce,
					to: received.to,
					value: received.value,
					data: received.data,
					gas: received.gas,
					type: "legacy",
					gasPrice: 99n,
				});
			},
		};
		await expect(
			signAndValidate({
				operationId: "a",
				transaction,
				signer,
				control,
				createdAtMs: 0,
				attemptIndex: 0,
			}),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		expect(transaction.fees).toEqual({ type: "legacy", gasPrice: 10n });
	});

	it.each([
		["zero priority fee", { type: "eip1559", maxFeePerGas: 100n, maxPriorityFeePerGas: 0n }],
		["zero legacy gas price", { type: "legacy", gasPrice: 0n }],
	] as const)("accepts a signed transaction with %s", async (_name, fees) => {
		const signer: WalletSigner = {
			address: account.address,
			async sign({ transaction: received }) {
				const base = { chainId: received.chainId, nonce: received.nonce, to: received.to };
				const gas = received.gas;
				if (fees.type === "legacy") {
					return account.signTransaction({ ...base, gas, type: "legacy", gasPrice: fees.gasPrice });
				}
				return account.signTransaction({
					...base,
					gas,
					type: "eip1559",
					maxFeePerGas: fees.maxFeePerGas,
					maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
				});
			},
		};
		const attempt = await signAndValidate({
			operationId: "a",
			transaction: { ...transaction, fees },
			signer,
			control,
			createdAtMs: 0,
			attemptIndex: 0,
		});
		expect(attempt.transaction.fees).toEqual(fees);
	});
});
