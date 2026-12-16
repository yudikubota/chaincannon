import type { Address } from "viem";
import type { OperationControl } from "../../src/interfaces/cancellation.js";
import type {
	InternalSignedAttempt,
	PreparedIntent,
	QuotedTransaction,
	SubmissionRef,
	WalletIdentity,
} from "../../src/lifecycle-types.js";
import type { NonceReservation, WalletNonceSnapshot } from "../../src/nonce-ledger-types.js";
import type { OperationRecord } from "../../src/transaction-store-types.js";

export const TEST_ADDRESS: Address = "0x1111111111111111111111111111111111111111";
export const TEST_DESTINATION: Address = "0x2222222222222222222222222222222222222222";

export function fixtureWallet(overrides: Partial<WalletIdentity> = {}): WalletIdentity {
	return { chainId: 1, address: TEST_ADDRESS, ...overrides };
}

export function fixtureControl(overrides: Partial<OperationControl> = {}): OperationControl {
	return { signal: new AbortController().signal, deadlineMs: 10_000, ...overrides };
}

export function fixtureIntent(overrides: Partial<PreparedIntent> = {}): PreparedIntent {
	return {
		...fixtureWallet(),
		to: TEST_DESTINATION,
		value: 0n,
		data: "0x",
		gas: 21_000n,
		fees: { type: "legacy", gasPrice: 1n },
		...overrides,
	};
}

export function fixtureQuote(overrides: Partial<QuotedTransaction> = {}): QuotedTransaction {
	const fees = { type: "legacy", gasPrice: 1n } as const;
	return {
		operationId: "op-1",
		intent: fixtureIntent({ fees }),
		quote: { fees, blockNumber: 1, blockHash: "0xabc", quotedAtMs: 0, expiresAtMs: 2_000 },
		...overrides,
	};
}

export function fixtureReservation(overrides: Partial<NonceReservation> = {}): NonceReservation {
	return {
		...fixtureWallet(),
		reservationId: "reservation-1",
		operationId: "op-1",
		nonce: 0,
		...overrides,
	};
}

export function fixtureAttempt(
	overrides: Partial<InternalSignedAttempt> = {},
): InternalSignedAttempt {
	return {
		hash: "0xabc",
		serialized: "0x1234",
		transaction: { ...fixtureIntent(), nonce: 0 },
		createdAtMs: 0,
		attemptIndex: 0,
		...overrides,
	};
}

export function fixtureRef(overrides: Partial<SubmissionRef> = {}): SubmissionRef {
	return {
		operationId: "op-1",
		chainId: 1,
		wallet: TEST_ADDRESS,
		nonce: 0,
		hashes: ["0xabc"],
		...overrides,
	};
}

export function fixtureWalletSnapshot(
	overrides: Partial<WalletNonceSnapshot> = {},
): WalletNonceSnapshot {
	return {
		wallet: fixtureWallet(),
		key: `nonce:1:${TEST_ADDRESS}`,
		revision: 0,
		initialized: true,
		latest: 0,
		pending: 0,
		nextNonce: 0,
		reusableNonces: [],
		reservations: [],
		paused: false,
		...overrides,
	};
}

export function fixtureOperationRecord(overrides: Partial<OperationRecord> = {}): OperationRecord {
	return {
		operationId: "op-1",
		wallet: fixtureWallet(),
		revision: 0,
		createdAtMs: 0,
		updatedAtMs: 0,
		timing: { createdAtEpochMs: 1_700_000_000_000 },
		state: { phase: "preparing" },
		attempts: [],
		exposures: [],
		replacementsCreated: 0,
		submitted: false,
		expired: false,
		...overrides,
	};
}
