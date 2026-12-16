import { createHash } from "node:crypto";
import { OperationCancelledError, type WalletSigner } from "@chaincannon/bench";
import { type HDAccount, type LocalAccount, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { BenchmarkConfigurationError } from "./types.js";

/**
 * Derives deterministic wallets from a BIP-39 mnemonic.
 *
 * - Execution wallets: m/44'/60'/0'/0/{0..n-1}
 * - Treasury wallet:   m/44'/60'/1'/0/0, or BENCHMARK_TREASURY_KEY when set
 *
 * Same mnemonic always produces the same wallets,
 * so funds are never lost if the process crashes mid-run.
 */
function buildSigner(account: LocalAccount): WalletSigner {
	return {
		address: account.address,
		sign: async ({ transaction: tx, control }) => {
			if (control.signal.aborted)
				throw new OperationCancelledError({ stage: "signing", reason: "caller" });
			const baseTx = {
				to: tx.to,
				value: tx.value,
				data: tx.data,
				gas: tx.gas,
				nonce: tx.nonce,
				chainId: tx.chainId,
			};
			const serialized =
				tx.fees.type === "legacy"
					? await account.signTransaction({
							...baseTx,
							type: "legacy",
							gasPrice: tx.fees.gasPrice,
						})
					: await account.signTransaction({ ...baseTx, ...tx.fees });
			if (control.signal.aborted)
				throw new OperationCancelledError({ stage: "signing", reason: "caller" });
			return serialized;
		},
	};
}

export function executionAccount(mnemonic: string, index: number): HDAccount {
	return mnemonicToAccount(mnemonic, { addressIndex: index });
}

export function treasuryAccount(mnemonic: string): LocalAccount {
	const key = process.env.BENCHMARK_TREASURY_KEY?.trim();
	if (!key) return mnemonicToAccount(mnemonic, { accountIndex: 1 });
	if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key))
		throw new BenchmarkConfigurationError("BENCHMARK_TREASURY_KEY must be a 32-byte hex private key");
	return privateKeyToAccount(key.startsWith("0x") ? (key as `0x${string}`) : `0x${key}`);
}

export function deriveExecutionWallets(mnemonic: string, count: number): WalletSigner[] {
	return Array.from({ length: count }, (_, i) => buildSigner(executionAccount(mnemonic, i)));
}

export function deriveTreasuryWallet(mnemonic: string): WalletSigner {
	return buildSigner(treasuryAccount(mnemonic));
}

/**
 * Returns first 16 hex chars of SHA-256(mnemonic).
 * Safe to store in manifests — cannot reverse to the mnemonic.
 */
export function mnemonicFingerprint(mnemonic: string): string {
	return createHash("sha256").update(mnemonic).digest("hex").slice(0, 16);
}

export function loadMnemonic(): string {
	const mnemonic = process.env.BENCHMARK_MNEMONIC;
	if (!mnemonic) {
		throw new BenchmarkConfigurationError(
			"BENCHMARK_MNEMONIC not set in .env. " +
				"Generate one with: node -e \"console.log(require('viem/accounts').generateMnemonic(require('viem/accounts').english))\"",
		);
	}
	return mnemonic.trim();
}
