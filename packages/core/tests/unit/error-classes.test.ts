import { describe, expect, it } from "vitest";
import {
	ConfigurationFrozenError,
	DeadlineExceededError,
	DuplicateOperationError,
	InvalidTransactionError,
	LifecycleStateError,
	OperationCancelledError,
	OperationNotFoundError,
	QueueCapacityError,
	QuoteExpiredError,
	ReplacementLimitError,
	RevisionConflictError,
	RpcRequestError,
	SubmissionFailedError,
	SubmissionUnknownError,
	TrackedCapacityError,
	TransactionRevertedError,
	UnreconciledWalletError,
	UnsafeNonceReleaseError,
	WalletPausedError,
	WalletUnavailableError,
} from "../../src/error-classes.js";
import type { SubmissionRef } from "../../src/lifecycle-types.js";
import type { FinalityEvidence } from "../../src/public-lifecycle-types.js";

const wallet = { chainId: 1, address: "0x1111111111111111111111111111111111111111" } as const;
const ref: SubmissionRef = {
	operationId: "op-1",
	wallet: wallet.address,
	chainId: 1,
	nonce: 7,
	hashes: ["0xabc"],
};
const finality: FinalityEvidence = {
	endpointId: "rpc-1",
	endpointLabel: "https://rpc.example",
	receipt: {
		transactionHash: "0xabc",
		blockNumber: 9,
		blockHash: "0xdef",
		status: 0,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	},
	blockTimestampSeconds: 1,
	observedAtEpochMs: 100,
	canonicalBlockHash: "0xdef",
	observedHead: { number: 10, hash: "0xbeef", timestampSeconds: 1, gasLimit: 30_000_000n },
	confirmations: 2,
};

describe("transaction outcome errors", () => {
	it("distinguishes definite failure from unknown submission and mined revert", () => {
		const failed = new SubmissionFailedError({
			outcome: "not-submitted",
			operationId: ref.operationId,
			stage: "signing",
			category: "signing",
			message: "provider URL with a secret should not become an error message",
			ref,
		});
		const unknown = new SubmissionUnknownError({
			outcome: "unknown",
			ref,
			reason: "tracking-deadline",
		});
		const reverted = new TransactionRevertedError({ ref, finality });

		expect([failed.outcome, unknown.outcome, reverted.outcome]).toEqual([
			"not-submitted",
			"unknown",
			"reverted",
		]);
		expect(failed).toMatchObject({
			code: "SUBMISSION_FAILED",
			category: "signing",
			stage: "signing",
			operationId: "op-1",
			ref,
		});
		expect(failed.message).not.toContain("secret");
		expect(unknown).toMatchObject({ code: "SUBMISSION_UNKNOWN", reason: "tracking-deadline", ref });
		expect(reverted).toMatchObject({ code: "TRANSACTION_REVERTED", ref, finality });
		expect(failed).toBeInstanceOf(Error);
		expect(unknown).toBeInstanceOf(Error);
		expect(reverted).toBeInstanceOf(Error);
	});

	it("copies only sanitized cause fields and does not expose raw extra properties", () => {
		const cause = {
			name: "RpcError",
			message: "safe",
			code: 42,
			stack: "provider stack with URL secret",
		};
		const error = new SubmissionUnknownError({
			outcome: "unknown",
			ref,
			reason: "broadcast-budget",
			cause,
		});
		expect(error.cause).toEqual({ name: "RpcError", message: "safe", code: 42 });
		expect(error.cause).not.toBe(cause);
		expect(JSON.stringify(error)).not.toContain("secret");
	});
});

describe("coordination errors", () => {
	it("distinguishes duplicate IDs, queued work, lifecycle misuse, and replacement caps", () => {
		const duplicate = new DuplicateOperationError({ operationId: "op-1" });
		const queue = new QueueCapacityError({ limit: 1_000, inUse: 1_000 });
		const lifecycle = new LifecycleStateError({ state: "closing", action: "send" });
		const replacement = new ReplacementLimitError({ operationId: "op-1", reason: "absolute-cap" });
		expect([duplicate.code, queue.code, lifecycle.code, replacement.code]).toEqual([
			"DUPLICATE_OPERATION",
			"QUEUE_CAPACITY",
			"LIFECYCLE_STATE",
			"REPLACEMENT_LIMIT",
		]);
		expect([duplicate.category, queue.category, lifecycle.category, replacement.category]).toEqual([
			"state",
			"capacity",
			"state",
			"preparation",
		]);
		expect(duplicate.details.operationId).toBe("op-1");
		expect(queue.details.limit).toBe(1_000);
		expect(lifecycle.details).toEqual({ state: "closing", action: "send" });
		expect(replacement.details.reason).toBe("absolute-cap");
	});

	it("preserves typed nonce and capacity evidence", () => {
		const errors = [
			new UnsafeNonceReleaseError({ wallet, reservationId: "r-1", operationId: "op-1" }),
			new UnreconciledWalletError({ wallet, latestNonce: 3, pendingNonce: 4, timeoutMs: 120_000 }),
			new WalletPausedError({ wallet, reason: "quarantine" }),
			new TrackedCapacityError({ limit: 1_000, inUse: 1_000 }),
			new WalletUnavailableError({ reason: "all-paused" }),
		];
		expect(errors.map((error) => error.code)).toEqual([
			"UNSAFE_NONCE_RELEASE",
			"UNRECONCILED_WALLET",
			"WALLET_PAUSED",
			"TRACKED_CAPACITY",
			"WALLET_UNAVAILABLE",
		]);
		expect(errors.map((error) => error.category)).toEqual([
			"nonce",
			"nonce",
			"paused",
			"capacity",
			"capacity",
		]);
		expect((errors[1] as UnreconciledWalletError).details.pendingNonce).toBe(4);
	});

	it("preserves revision, timing, and lifecycle evidence", () => {
		const errors = [
			new QuoteExpiredError({ operationId: "op-1", expiresAtEpochMs: 5, observedAtEpochMs: 6 }),
			new RevisionConflictError({ operationId: "op-1", expectedRevision: 1, actualRevision: 2 }),
			new OperationNotFoundError({ operationId: "op-1" }),
			new OperationCancelledError({ operationId: "op-1", stage: "checkpoint", reason: "caller" }),
			new DeadlineExceededError({ operationId: "op-1", stage: "tracking", deadlineMs: 120_000 }),
			new ConfigurationFrozenError({ field: "wallets" }),
			new InvalidTransactionError({ field: "chainId", reason: "mismatch" }),
		];
		expect(errors.map((error) => error.name)).toEqual([
			"QuoteExpiredError",
			"RevisionConflictError",
			"OperationNotFoundError",
			"OperationCancelledError",
			"DeadlineExceededError",
			"ConfigurationFrozenError",
			"InvalidTransactionError",
		]);
		expect((errors[1] as RevisionConflictError).details.actualRevision).toBe(2);
		expect(errors.every((error) => error instanceof Error)).toBe(true);
	});
});

describe("transport errors", () => {
	it("records exposure semantics without logging endpoint credentials", () => {
		const error = new RpcRequestError({
			kind: "transport",
			method: "eth_sendRawTransaction",
			endpointId: "rpc-1",
			endpointLabel: "https://rpc.example",
			possibleExposure: true,
			cause: { name: "NetworkError", message: "safe" },
		});
		expect(error).toMatchObject({ code: "RPC_REQUEST_FAILED", category: "rpc" });
		expect(error.details.possibleExposure).toBe(true);
		expect(error.message).toBe("RPC transport failure");
		expect(error.message).not.toContain("rpc.example");
	});
});
