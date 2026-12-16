import { describe, expect, it } from "vitest";
import { DefaultTransactionPreparer } from "../../src/defaults/transaction-preparer.js";
import { SubmissionFailedError } from "../../src/error-classes.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";

describe("DefaultTransactionPreparer fee freshness", () => {
	it("classifies an estimate revert as a typed preparation failure", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const preparer = new DefaultTransactionPreparer({
			clock,
			rpc,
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
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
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
		rpc.enqueueRead("eth_maxPriorityFeePerGas", {
			value: 5n,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
		rpc.enqueueReadError(
			"eth_estimateGas",
			new RpcRequestError({
				kind: "rejected",
				method: "eth_estimateGas",
				endpointId: "fake",
				endpointLabel: "fake",
				possibleExposure: false,
				rpcCode: 3,
			}),
		);
		await expect(
			preparer.quote({
				operationId: "a",
				wallet,
				request: { to: `0x${"22".repeat(20)}` },
				control,
			}),
		).rejects.toMatchObject({
			name: SubmissionFailedError.name,
			stage: "preparation",
			category: "estimation",
			operationId: "a",
		});
	});

	it("requotes when fees are invalidated during gas estimation", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		const preparer = new DefaultTransactionPreparer({
			clock,
			rpc,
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
		const wallet = { chainId: 8453, address: `0x${"11".repeat(20)}` as const };
		const control = { signal: new AbortController().signal, deadlineMs: 30_000 };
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
		head();
		tip(5n);
		let finishEstimate: (gas: bigint) => void = () => undefined;
		let notifyStarted: () => void = () => undefined;
		const estimateStarted = new Promise<void>((done) => {
			notifyStarted = done;
		});
		rpc.enqueueReadStep("eth_estimateGas", async () => {
			notifyStarted();
			return {
				value: await new Promise<bigint>((done) => {
					finishEstimate = done;
				}),
				endpointId: "fake",
				endpointLabel: "fake",
				observedAtMs: 0,
			};
		});
		const pending = preparer.quote({
			operationId: "a",
			wallet,
			request: { to: `0x${"22".repeat(20)}` },
			control,
		});
		await estimateStarted;
		preparer.invalidateFees(wallet.chainId);
		head();
		tip(9n);
		rpc.enqueueRead("eth_estimateGas", {
			value: 30_000n,
			endpointId: "fake",
			endpointLabel: "fake",
			observedAtMs: 0,
		});
		finishEstimate(21_000n);
		const quoted = await pending;
		expect(quoted.intent.fees).toEqual({
			type: "eip1559",
			maxFeePerGas: 209n,
			maxPriorityFeePerGas: 9n,
		});
		expect(quoted.intent.gas).toBe(36_000n);
		expect(rpc.reads.filter((read) => read.method === "eth_estimateGas")).toHaveLength(2);
	});
});
