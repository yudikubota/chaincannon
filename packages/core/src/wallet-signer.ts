import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ConfigurationError, OperationCancelledError } from "./error-classes.js";
import type { WalletSigner } from "./interfaces/transaction-preparer.js";

export function createEoaSigner(privateKey: string): WalletSigner {
	if (typeof privateKey !== "string")
		throw new ConfigurationError({ field: "privateKey", reason: "invalid" });
	const key = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
	if (!/^0x[0-9a-f]{64}$/i.test(key))
		throw new ConfigurationError({ field: "privateKey", reason: "invalid" });
	const account = accountFromKey(key as Hex);
	return Object.freeze({
		address: account.address,
		sign: async ({ transaction, control }) => {
			if (control.signal.aborted)
				throw new OperationCancelledError({ stage: "signing", reason: "caller" });
			const { chainId, nonce, to, value, data, gas, fees } = transaction;
			const base = { chainId, nonce, to, value, data, gas };
			const serialized = await account.signTransaction(
				fees.type === "legacy"
					? { ...base, type: "legacy", gasPrice: fees.gasPrice }
					: { ...base, ...fees },
			);
			if (control.signal.aborted)
				throw new OperationCancelledError({ stage: "signing", reason: "caller" });
			return serialized;
		},
	} satisfies WalletSigner);
}

function accountFromKey(key: Hex) {
	try {
		return privateKeyToAccount(key);
	} catch {
		throw new ConfigurationError({ field: "privateKey", reason: "invalid" });
	}
}
