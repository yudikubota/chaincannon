import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { DefaultTransactionPreparer } from "../../src/defaults/transaction-preparer.js";
import { OperationCancelledError } from "../../src/error-classes.js";
import type { GasPolicy } from "../../src/interfaces/gas-policy.js";
import type { WalletSigner } from "../../src/interfaces/transaction-preparer.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";

function setup(gasPolicy?: GasPolicy) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const preparer = new DefaultTransactionPreparer({
		clock,
		rpc,
		gasPolicy,
		feeQuoteTtlMs: 2_000,
		gasLimitMultiplierBps: 12_000n,
		estimateCache: { enabled: false, ttlMs: 2_000, maxEntries: 2 },
		replacement: {
			afterMs: 30_000,
			maxReplacements: 3,
			bumpBps: 11_250n,
			repairIntervalMs: 5_000,
		},
	});
	const head = () =>
		rpc.enqueueRead("eth_getBlockByNumber", {
			value: {
				number: 100,
				hash: `0x${"aa".repeat(32)}`,
				timestampSeconds: 1,
				gasLimit: 30_000_000n,
				baseFeePerGas: 100n,
				transactions: [],
			},
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
	const tip = (value: bigint) =>
		rpc.enqueueRead("eth_maxPriorityFeePerGas", {
			value,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
	return { clock, rpc, preparer, head, tip };
}

describe("DefaultTransactionPreparer shared reads", () => {
	it("gives policies epoch quotes while preserving internal expiry and epoch error details", async () => {
		const evaluate = vi.fn((_input: import("../../src/index.js").GasEvaluation) => ({
			action: "approve" as const,
		}));
		const { clock, preparer, head, tip } = setup({ evaluate });
		head();
		tip(5n);
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
		const quoted = await preparer.quote({
			operationId: "epoch",
			wallet,
			request: { to: wallet.address, gas: 21_000n },
			control,
		});
		const quote = evaluate.mock.calls[0][0].quote;
		expect(quote.quotedAtEpochMs).toBe(clock.epochMs());
		expect(quote).not.toHaveProperty("quotedAtMs");
		expect(quoted.quote.expiresAtMs).toBe(2_000);
		const epoch = clock.epochMs();
		vi.spyOn(clock, "epochMs").mockReturnValue(epoch + 90_000);
		clock.advance(2_001);
		await expect(
			preparer.prepare({
				quoted,
				control,
				reservation: { ...wallet, operationId: "epoch", reservationId: "r", nonce: 0 },
				signer: { address: wallet.address, sign: async () => "0x" },
			}),
		).rejects.toMatchObject({
			details: { expiresAtEpochMs: epoch + 2_000, observedAtEpochMs: epoch + 2_001 },
		});
	});

	it("keeps a coalesced estimate alive when its first caller aborts", async () => {
		const { rpc, preparer, head, tip } = setup();
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const firstSignal = new AbortController();
		head();
		tip(5n);
		let finishEstimate: () => void = () => undefined;
		let notifyStarted: () => void = () => undefined;
		const started = new Promise<void>((done) => {
			notifyStarted = done;
		});
		rpc.enqueueReadStep("eth_estimateGas", async (input) => {
			expect(input.control.signal).not.toBe(firstSignal.signal);
			notifyStarted();
			await new Promise<void>((done) => {
				finishEstimate = done;
			});
			return { value: 21_000n, endpointId: "fake", endpointLabel: "fake", observedAtMs: 0 };
		});
		const request = { to: `0x${"22".repeat(20)}` as const };
		const first = preparer.quote({
			operationId: "a",
			wallet,
			request,
			control: { signal: firstSignal.signal, deadlineMs: 30_000 },
		});
		await started;
		head();
		const second = preparer.quote({
			operationId: "b",
			wallet,
			request,
			control: { signal: new AbortController().signal, deadlineMs: 30_000 },
		});
		firstSignal.abort();
		await expect(first).rejects.toBeInstanceOf(OperationCancelledError);
		finishEstimate();
		expect((await second).intent.gas).toBe(25_200n);
		expect(rpc.reads.filter((read) => read.method === "eth_estimateGas")).toHaveLength(1);
	});

	it("refreshes only a deferred operation and keeps another operation's quote usable", async () => {
		let deferA = true;
		let notifyDeferred: () => void = () => undefined;
		const deferredStarted = new Promise<void>((done) => {
			notifyDeferred = done;
		});
		const gasPolicy: GasPolicy = {
			evaluate: (input) => {
				if (input.operationId === "a" && deferA) {
					deferA = false;
					notifyDeferred();
					return { action: "defer", waitMs: 100, reason: "wait" };
				}
				return { action: "approve" };
			},
		};
		const { clock, rpc, preparer, head, tip } = setup(gasPolicy);
		const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
		const wallet = { chainId: 8453, address: account.address };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
		const request = { to: `0x${"22".repeat(20)}` as const, gas: 21_000n };
		head();
		tip(5n);
		const other = await preparer.quote({ operationId: "b", wallet, request, control });
		head();
		const deferred = preparer.quote({ operationId: "a", wallet, request, control });
		await deferredStarted;
		for (let step = 0; step < 10 && clock.pendingSleeps() === 0; step++) await Promise.resolve();
		expect(clock.pendingSleeps()).toBe(1);
		head();
		tip(9n);
		clock.advance(100);
		const refreshed = await deferred;
		expect(refreshed.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 209n,
			maxPriorityFeePerGas: 9n,
		});
		const signer: WalletSigner = {
			address: account.address,
			async sign({ transaction }) {
				if (transaction.fees.type !== "eip1559") return "0x";
				return account.signTransaction({
					chainId: transaction.chainId,
					nonce: transaction.nonce,
					to: transaction.to,
					value: transaction.value,
					data: transaction.data,
					gas: transaction.gas,
					type: "eip1559",
					maxFeePerGas: transaction.fees.maxFeePerGas,
					maxPriorityFeePerGas: transaction.fees.maxPriorityFeePerGas,
				});
			},
		};
		const reservation = { ...wallet, operationId: "b", reservationId: "r", nonce: 4 };
		expect(
			(await preparer.prepare({ quoted: other, reservation, signer, control })).transaction.fees,
		).toEqual(other.intent.fees);
		expect(rpc.reads.filter((read) => read.method === "eth_maxPriorityFeePerGas")).toHaveLength(2);
	});
});
