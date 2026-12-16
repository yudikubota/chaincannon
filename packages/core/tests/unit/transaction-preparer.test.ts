import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { DefaultTransactionPreparer } from "../../src/defaults/transaction-preparer.js";
import { InvalidTransactionError, QuoteExpiredError } from "../../src/error-classes.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import { ReplacementLimitError } from "../../src/error-state.js";
import type {
	ReplacementOptions,
	TransactionPreparerOptions,
	WalletSigner,
} from "../../src/interfaces/transaction-preparer.js";
import type { InternalSignedAttempt, PreparedTransaction } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";

const key = `0x${"11".repeat(32)}` as const;
const account = privateKeyToAccount(key);
const to = `0x${"22".repeat(20)}` as const;
const blockHash = `0x${"aa".repeat(32)}` as const;
const wallet = { chainId: 8453, address: account.address };
const replacement: ReplacementOptions = {
	afterMs: 30_000,
	maxReplacements: 3,
	bumpBps: 11_250n,
	repairIntervalMs: 5_000,
};

function setup(overrides: Partial<TransactionPreparerOptions> = {}) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const options: TransactionPreparerOptions = {
		clock,
		rpc,
		replacement,
		estimateCache: { enabled: false, ttlMs: 2_000, maxEntries: 1_024 },
		feeQuoteTtlMs: 2_000,
		gasLimitMultiplierBps: 12_000n,
		...overrides,
	};
	const preparer = new DefaultTransactionPreparer(options);
	const control = { signal: new AbortController().signal, deadlineMs: 60_000 };
	const head = (baseFeePerGas?: bigint, hash = blockHash, number = 100) => {
		rpc.enqueueRead("eth_getBlockByNumber", {
			value: {
				number,
				hash,
				timestampSeconds: 1,
				gasLimit: 30_000_000n,
				transactions: [],
				baseFeePerGas,
			},
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: clock.now(),
		});
	};
	const read = <M extends "eth_gasPrice" | "eth_maxPriorityFeePerGas" | "eth_estimateGas">(
		method: M,
		value: bigint,
	) => {
		rpc.enqueueRead(method, {
			value,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: clock.now(),
		});
	};
	return { clock, rpc, preparer, control, head, read };
}

function signer(): WalletSigner {
	return {
		address: account.address,
		async sign({ transaction }) {
			return signTransaction(transaction);
		},
	};
}

function signTransaction(tx: PreparedTransaction) {
	const common = {
		chainId: tx.chainId,
		nonce: tx.nonce,
		to: tx.to,
		value: tx.value,
		data: tx.data,
		gas: tx.gas,
	};
	if (tx.fees.type === "legacy") {
		return account.signTransaction({ ...common, type: "legacy", gasPrice: tx.fees.gasPrice });
	}
	return account.signTransaction({
		...common,
		type: "eip1559",
		maxFeePerGas: tx.fees.maxFeePerGas,
		maxPriorityFeePerGas: tx.fees.maxPriorityFeePerGas,
	});
}

describe("DefaultTransactionPreparer", () => {
	it("coalesces a fresh EIP-1559 quote and estimate, then refreshes after expiry", async () => {
		const { preparer, clock, rpc, control, head, read } = setup();
		head(100n);
		read("eth_maxPriorityFeePerGas", 5n);
		read("eth_estimateGas", 21_001n);
		const input = { operationId: "a", wallet, request: { to }, control };
		const [first, second] = await Promise.all([preparer.quote(input), preparer.quote(input)]);
		expect(first.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 205n,
			maxPriorityFeePerGas: 5n,
		});
		expect(first.intent.gas).toBe(25_202n);
		expect(second.intent).toEqual(first.intent);
		expect(rpc.reads.filter((read) => read.method === "eth_estimateGas")).toHaveLength(1);
		clock.advance(2_001);
		head(110n, `0x${"bb".repeat(32)}`, 101);
		read("eth_maxPriorityFeePerGas", 7n);
		read("eth_estimateGas", 21_000n);
		const fresh = await preparer.quote(input);
		expect(fresh.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 227n,
			maxPriorityFeePerGas: 7n,
		});
	});

	it("keeps EIP-1559 when tip RPC fails and uses fallback tip", async () => {
		const { preparer, rpc, control, head } = setup({ fallbackPriorityFeePerGasWei: 3n });
		head(100n);
		rpc.enqueueReadError(
			"eth_maxPriorityFeePerGas",
			new RpcRequestError({
				kind: "rejected",
				method: "eth_maxPriorityFeePerGas",
				endpointId: "fake",
				endpointLabel: "fake",
				possibleExposure: false,
				rpcCode: -32601,
			}),
		);
		const quote = await preparer.quote({
			operationId: "a",
			wallet,
			request: { to, gas: 21_000n },
			control,
		});
		expect(quote.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 203n,
			maxPriorityFeePerGas: 3n,
		});
	});

	it("does not mask a transport failure in priority fee lookup", async () => {
		const { preparer, rpc, control, head } = setup({ fallbackPriorityFeePerGasWei: 3n });
		head(100n);
		const failure = new RpcRequestError({
			kind: "transport",
			method: "eth_maxPriorityFeePerGas",
			endpointId: "fake",
			endpointLabel: "fake",
			possibleExposure: false,
		});
		rpc.enqueueReadError("eth_maxPriorityFeePerGas", failure);
		await expect(
			preparer.quote({ operationId: "a", wallet, request: { to, gas: 21_000n }, control }),
		).rejects.toBe(failure);
	});

	it("invalidates fees after underpricing and expires an old quote on an observed new head", async () => {
		const { preparer, control, head, read } = setup();
		head(100n);
		read("eth_maxPriorityFeePerGas", 5n);
		const input = { operationId: "a", wallet, request: { to, gas: 21_000n }, control };
		const first = await preparer.quote(input);
		preparer.invalidateFees(wallet.chainId);
		head(100n);
		read("eth_maxPriorityFeePerGas", 9n);
		const second = await preparer.quote(input);
		expect(second.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 209n,
			maxPriorityFeePerGas: 9n,
		});
		head(110n, `0x${"bb".repeat(32)}`, 101);
		read("eth_maxPriorityFeePerGas", 10n);
		await preparer.quote(input);
		const reservation = { ...wallet, nonce: 4, operationId: "a", reservationId: "r" };
		await expect(
			preparer.prepare({ quoted: first, reservation, signer: signer(), control }),
		).rejects.toBeInstanceOf(QuoteExpiredError);
	});

	it("signs legacy bytes, computes local hash, and rejects expired quotes", async () => {
		const { preparer, clock, control, head, read } = setup();
		head();
		read("eth_gasPrice", 10n);
		const quoted = await preparer.quote({
			operationId: "a",
			wallet,
			request: { to, gas: 21_000n },
			control,
		});
		const reservation = { ...wallet, nonce: 4, operationId: "a", reservationId: "r" };
		const attempt = await preparer.prepare({ quoted, reservation, signer: signer(), control });
		expect(attempt.hash).toBe(keccak256(attempt.serialized));
		expect(attempt.transaction.fees.type).toBe("legacy");
		await expect(
			preparer.prepare({
				quoted,
				reservation,
				signer: signer(),
				control: { signal: control.signal, deadlineMs: Infinity },
			}),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		clock.advance(2_000);
		await expect(
			preparer.prepare({ quoted, reservation, signer: signer(), control }),
		).rejects.toBeInstanceOf(QuoteExpiredError);
	});

	it("rejects a signer that changes the reserved nonce", async () => {
		const { preparer, control, head, read } = setup();
		head();
		read("eth_gasPrice", 10n);
		const quoted = await preparer.quote({
			operationId: "a",
			wallet,
			request: { to, gas: 21_000n },
			control,
		});
		const wrong: WalletSigner = {
			address: account.address,
			async sign({ transaction }) {
				return signTransaction({ ...transaction, nonce: transaction.nonce + 1 });
			},
		};
		await expect(
			preparer.prepare({
				quoted,
				reservation: { ...wallet, nonce: 4, operationId: "a", reservationId: "r" },
				signer: wrong,
				control,
			}),
		).rejects.toBeInstanceOf(InvalidTransactionError);
	});

	it("constructs a same-nonce legacy replacement while preserving execution fields", async () => {
		const { preparer, control, head, read } = setup();
		head();
		read("eth_gasPrice", 10n);
		const quoted = await preparer.quote({
			operationId: "a",
			wallet,
			request: { to, gas: 21_000n },
			control,
		});
		const reservation = { ...wallet, nonce: 4, operationId: "a", reservationId: "r" };
		const first = await preparer.prepare({ quoted, reservation, signer: signer(), control });
		head();
		const family: InternalSignedAttempt[] = [first];
		const exposures = [
			{ hash: first.hash, invocationCount: 1, rejectionCount: 0, uncertain: false, accepted: true },
		];
		const bumped = await preparer.quote({
			operationId: "a",
			wallet,
			request: { to, gas: 21_000n },
			replacement: { family, exposures, replacementsCreated: 0 },
			control,
		});
		const next = await preparer.prepareReplacement({
			quoted: bumped,
			reservation,
			signer: signer(),
			family,
			exposures,
			replacementsCreated: 0,
			control,
		});
		expect(next.transaction.fees).toEqual({ type: "legacy", gasPrice: 12n });
		expect(next.transaction.nonce).toBe(first.transaction.nonce);
		expect(next.transaction.to).toBe(first.transaction.to);
		expect(next.hash).toBe(keccak256(next.serialized));
		await expect(
			preparer.prepareReplacement({
				quoted: bumped,
				reservation,
				signer: signer(),
				family,
				exposures,
				replacementsCreated: 3,
				control,
			}),
		).rejects.toBeInstanceOf(ReplacementLimitError);
	});
});
