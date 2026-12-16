import {
	keccak256,
	parseTransaction,
	recoverTransactionAddress,
	type TransactionSerialized,
} from "viem";
import { InvalidTransactionError, SubmissionFailedError } from "../error-classes.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { WalletSigner } from "../interfaces/transaction-preparer.js";
import type { InternalSignedAttempt, PreparedTransaction } from "../lifecycle-types.js";

interface SignInput {
	readonly operationId: string;
	readonly transaction: PreparedTransaction;
	readonly signer: WalletSigner;
	readonly control: OperationControl;
	readonly createdAtMs: number;
	readonly attemptIndex: number;
}

export async function signAndValidate(input: SignInput): Promise<InternalSignedAttempt> {
	const transaction = Object.freeze({
		...input.transaction,
		fees: Object.freeze({ ...input.transaction.fees }),
	});
	const { signer } = input;
	if (signer.address.toLowerCase() !== transaction.address.toLowerCase()) {
		throw new InvalidTransactionError({ field: "signer", reason: "mismatch" });
	}
	let serialized: InternalSignedAttempt["serialized"];
	try {
		serialized = await signer.sign({ transaction, control: input.control });
	} catch (error) {
		throw new SubmissionFailedError(
			{
				operationId: input.operationId,
				outcome: "not-submitted",
				stage: "signing",
				category: "signing",
				message: "Wallet signing failed",
			},
			error,
		);
	}
	let parsed: ReturnType<typeof parseTransaction>;
	let sender: string;
	try {
		parsed = parseTransaction(serialized);
		sender = await recoverTransactionAddress({
			serializedTransaction: serialized as TransactionSerialized,
		});
	} catch {
		throw new InvalidTransactionError({ field: "serialized", reason: "invalid" });
	}
	if (sender.toLowerCase() !== transaction.address.toLowerCase()) mismatch("sender");
	if (parsed.chainId !== transaction.chainId) mismatch("chainId");
	if (parsed.nonce !== transaction.nonce) mismatch("nonce");
	if (parsed.to?.toLowerCase() !== transaction.to.toLowerCase()) mismatch("to");
	if ((parsed.value ?? 0n) !== transaction.value) mismatch("value");
	if ((parsed.data ?? "0x").toLowerCase() !== transaction.data.toLowerCase()) mismatch("data");
	if (parsed.gas !== transaction.gas) mismatch("gas");
	if (parsed.accessList && parsed.accessList.length > 0) mismatch("accessList");
	// viem parses zero-valued fee fields as undefined
	if (transaction.fees.type === "legacy") {
		if (parsed.type !== "legacy" || (parsed.gasPrice ?? 0n) !== transaction.fees.gasPrice)
			mismatch("fees");
	} else {
		if (parsed.type !== "eip1559") mismatch("type");
		if ((parsed.maxFeePerGas ?? 0n) !== transaction.fees.maxFeePerGas) mismatch("maxFeePerGas");
		if ((parsed.maxPriorityFeePerGas ?? 0n) !== transaction.fees.maxPriorityFeePerGas)
			mismatch("maxPriorityFeePerGas");
	}
	return {
		hash: keccak256(serialized),
		serialized,
		transaction,
		createdAtMs: input.createdAtMs,
		attemptIndex: input.attemptIndex,
	};
}

function mismatch(field: string): never {
	throw new InvalidTransactionError({ field, reason: "mismatch" });
}
