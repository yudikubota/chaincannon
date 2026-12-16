import type { TransactionSerialized } from "viem";
import { parseTransaction, recoverTransactionAddress } from "viem";
import { describe, expect, expectTypeOf, it } from "vitest";
import { MaxGasPolicy } from "../../src/advanced.js";
import type {
	AutoFundOptions,
	ResolvedFees,
	RpcEndpointOptions,
	UnknownReason,
} from "../../src/index.js";
import * as publicApi from "../../src/index.js";
import { ConfigurationError, createEoaSigner, OperationCancelledError } from "../../src/index.js";
import { fixtureControl } from "../support/reliability-fixtures.js";

const KEY = `0x${"1".repeat(64)}`;
const DESTINATION = "0x2222222222222222222222222222222222222222";
const variants: ResolvedFees[] = [
	{ type: "legacy", gasPrice: 9n },
	{ type: "eip1559", maxFeePerGas: 12n, maxPriorityFeePerGas: 3n },
];

it("omits unused options and unknown-outcome reasons from the public contract", () => {
	expectTypeOf<RpcEndpointOptions>().not.toHaveProperty("wsUrl");
	expectTypeOf<RpcEndpointOptions>().not.toHaveProperty("weight");
	expectTypeOf<AutoFundOptions>().not.toHaveProperty("minBalanceWei");
	expectTypeOf<AutoFundOptions>().not.toHaveProperty("lowBalanceThresholdWei");
	expectTypeOf<AutoFundOptions>().toHaveProperty("minTopUpWei").toEqualTypeOf<bigint>();
	expectTypeOf<Extract<UnknownReason, "replacement-cap">>().toBeNever();
});

describe("public EOA signer", () => {
	it.each(variants)(
		"signs exact $type fields without implicit gas or chain defaults",
		async (fees) => {
			const signer = createEoaSigner(KEY);
			const transaction = {
				chainId: 8453,
				address: signer.address,
				nonce: 7,
				to: DESTINATION,
				value: 123n,
				data: "0x1234",
				gas: 40_001n,
				fees,
			} as const;
			const serialized = await signer.sign({ transaction, control: fixtureControl() });
			expect(
				await recoverTransactionAddress({
					serializedTransaction: serialized as TransactionSerialized,
				}),
			).toBe(signer.address);
			expect(parseTransaction(serialized)).toMatchObject({
				chainId: 8453,
				nonce: 7,
				to: DESTINATION,
				value: 123n,
				data: "0x1234",
				gas: 40_001n,
				...fees,
			});
			expect(Object.keys(signer).sort()).toEqual(["address", "sign"]);
		},
	);
	it.each(["SECRET", "0x00", `0x${"0".repeat(64)}`, `0x${"f".repeat(64)}`])(
		"rejects invalid key without retaining it",
		(key) => {
			try {
				createEoaSigner(key);
				throw new ConfigurationError({ field: "test.expected-rejection", reason: "missing" });
			} catch (error) {
				expect(error).toBeInstanceOf(ConfigurationError);
				expect(error).toMatchObject({ details: { field: "privateKey", reason: "invalid" } });
				expect(JSON.stringify(error)).not.toContain(key);
			}
		},
	);
	it.each([undefined, null, 42, {}])(
		"rejects non-string private keys with ConfigurationError",
		(value) => {
			expect(() => createEoaSigner(value as string)).toThrow(ConfigurationError);
		},
	);
	it("rejects cancelled signing", async () => {
		const signer = createEoaSigner(KEY);
		const controller = new AbortController();
		controller.abort();
		await expect(
			signer.sign({
				transaction: {
					chainId: 1,
					address: signer.address,
					nonce: 0,
					to: DESTINATION,
					value: 0n,
					data: "0x",
					gas: 21_000n,
					fees: variants[0],
				},
				control: fixtureControl({ signal: controller.signal }),
			}),
		).rejects.toBeInstanceOf(OperationCancelledError);
	});
});

it("snapshots absolute fee caps instead of retaining mutable plugin options", () => {
	const options = { maxExecutionFeeWei: 20_000n };
	const policy = new MaxGasPolicy(options);
	options.maxExecutionFeeWei = 1_000_000n;
	const fees = { type: "legacy", gasPrice: 1n } as const;
	expect(
		policy.evaluate({
			operationId: "cap",
			phase: "initial",
			control: fixtureControl(),
			executionFeeBoundWei: 21_000n,
			proposed: {
				chainId: 1,
				address: DESTINATION,
				to: DESTINATION,
				value: 0n,
				data: "0x",
				gas: 21_000n,
				fees,
			},
			quote: {
				fees,
				blockNumber: 1,
				blockHash: "0xab",
				quotedAtEpochMs: 0,
				expiresAtEpochMs: 1_000,
			},
		}),
	).toEqual({ action: "reject", reason: "Execution fee exceeds maxExecutionFeeWei" });
});

it("keeps component implementations and extension methods outside the root API", async () => {
	const expectedValues = [
		"ChainCannon",
		"createEoaSigner",
		"autoFund",
		"maxGas",
		"ReliabilityError",
		"ConfigurationError",
		"ConfigurationFrozenError",
		"SubmissionFailedError",
		"SubmissionUnknownError",
		"TransactionRevertedError",
		"InvalidTransactionError",
		"UnsafeNonceReleaseError",
		"UnreconciledWalletError",
		"WalletPausedError",
		"TrackedCapacityError",
		"QueueCapacityError",
		"WalletUnavailableError",
		"QuoteExpiredError",
		"RevisionConflictError",
		"OperationNotFoundError",
		"OperationCancelledError",
		"DeadlineExceededError",
		"RpcRequestError",
		"DuplicateOperationError",
		"LifecycleStateError",
		"ReplacementLimitError",
	];
	expect(Object.keys(publicApi).sort()).toEqual(expectedValues.sort());
	const cannon = new publicApi.ChainCannon({
		chainId: 31337,
		wallets: [createEoaSigner(KEY)],
		rpcEndpoints: [{ endpointId: "unconnected", url: "http://127.0.0.1:1" }],
	});
	expect(Object.getOwnPropertyNames(Object.getPrototypeOf(cannon)).sort()).toEqual(
		[
			"constructor",
			"use",
			"init",
			"send",
			"sendAndWait",
			"waitForConfirmation",
			"close",
			"state",
			"getOperation",
			"on",
			"off",
		].sort(),
	);
	expect("submitFactory" in cannon).toBe(false);
	expect("wallet" in publicApi.ChainCannon).toBe(false);
	await cannon.close();
});

// @ts-expect-error Component factories are available only from the experimental subpath.
export type RootFactoriesMustStayHidden = publicApi.ComponentFactories;
