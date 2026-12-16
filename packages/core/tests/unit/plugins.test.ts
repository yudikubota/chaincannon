import { describe, expect, it, vi } from "vitest";
import { DefaultCancellationFactory } from "../../src/defaults/cancellation-factory.js";
import { MaxGasPolicy } from "../../src/defaults/max-gas-policy.js";
import {
	ConfigurationError,
	DeadlineExceededError,
	InvalidTransactionError,
	SubmissionUnknownError,
} from "../../src/error-classes.js";
import type { ControlHooks, FundingRequest } from "../../src/interfaces/lifecycle-hooks.js";
import type { PluginContext } from "../../src/interfaces/plugin.js";
import type { FinalReceiptEvent } from "../../src/lifecycle-events.js";
import type { SubmissionRef } from "../../src/lifecycle-types.js";
import { autoFund } from "../../src/plugins/auto-fund.js";
import { maxGas } from "../../src/plugins/max-gas.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl, fixtureRef, fixtureWallet } from "../support/reliability-fixtures.js";

function finalEvent(ref: SubmissionRef): FinalReceiptEvent {
	return {
		operationId: ref.operationId,
		revision: 4,
		ref,
		hash: ref.hashes[0]!,
		late: false,
		latency: null,
		finality: {
			endpointId: "rpc-1",
			endpointLabel: "rpc-1",
			observedAtEpochMs: 10,
			blockTimestampSeconds: 1,
			canonicalBlockHash: "0xab",
			confirmations: 1,
			observedHead: { number: 1, hash: "0xab", timestampSeconds: 1, gasLimit: 30_000_000n },
			receipt: {
				transactionHash: ref.hashes[0]!,
				blockNumber: 1,
				blockHash: "0xab",
				status: 1,
				gasUsed: 21_000n,
				effectiveGasPrice: 1n,
			},
		},
	};
}

function setup() {
	const unregister = vi.fn();
	const registerControlHooks = vi.fn<PluginContext["registerControlHooks"]>(() => unregister);
	const observe = vi.fn<PluginContext["observe"]>(() => unregister);
	const context = {
		registerControlHooks,
		observe,
		registerGasPolicy: vi.fn<PluginContext["registerGasPolicy"]>(() => unregister),
		submitMaintenance: vi.fn<PluginContext["submitMaintenance"]>(async (input) =>
			fixtureRef({ operationId: input.operationId }),
		),
		waitForConfirmation: vi.fn<PluginContext["waitForConfirmation"]>(async (ref) =>
			finalEvent(ref),
		),
	} satisfies PluginContext;
	return {
		context,
		unregister,
		hooks: () =>
			registerControlHooks.mock.calls[0]![0] as Required<Pick<ControlHooks, "onFundingRequired">>,
	};
}

const options = { refundAmountWei: 10n, minTopUpWei: 5n };
const request = (): FundingRequest => ({
	operationId: "mint-1",
	wallet: fixtureWallet(),
	requiredBalanceWei: 20n,
	control: fixtureControl(),
});

describe("maxGas", () => {
	it("registers a maxGas options policy and unregisters exactly once", () => {
		const { context, unregister } = setup();
		const options = { maxExecutionFeeWei: 100n };
		const cleanup = maxGas(context, options)!;
		expect(context.registerGasPolicy).toHaveBeenCalledWith(expect.any(MaxGasPolicy));
		cleanup({ mode: "cancel", control: fixtureControl() });
		cleanup({ mode: "cancel", control: fixtureControl() });
		expect(unregister).toHaveBeenCalledOnce();
		expect(() => maxGas(context)).toThrow(ConfigurationError);
	});
});

describe("autoFund", () => {
	it("uses minTopUpWei as the top-up amount floor", async () => {
		const { context, hooks } = setup();
		const cleanup = autoFund(context, { ...options, minTopUpWei: 30n })!;
		expect((await hooks().onFundingRequired(request())).kind).toBe("funded");
		expect(context.submitMaintenance.mock.calls[0]![0].request.value).toBe(30n);
		await cleanup({ mode: "cancel", control: fixtureControl() });
	});

	it("coalesces destination top-ups and waits for settlement before reporting funded", async () => {
		const { context, hooks } = setup();
		let complete!: (event: FinalReceiptEvent) => void;
		context.waitForConfirmation.mockImplementation(
			() =>
				new Promise((resolve) => {
					complete = resolve;
				}),
		);
		const cleanup = autoFund(context, options)!;
		const first = hooks().onFundingRequired(request());
		const second = hooks().onFundingRequired({ ...request(), operationId: "mint-2" });
		await Promise.resolve();
		await Promise.resolve();
		expect(context.submitMaintenance).toHaveBeenCalledOnce();
		expect(context.submitMaintenance.mock.calls[0]![0].request.value).toBe(20n);
		expect(context.waitForConfirmation).toHaveBeenCalledOnce();
		const ref = context.waitForConfirmation.mock.calls[0]![0];
		complete(finalEvent(ref));
		expect(await first).toEqual({ kind: "funded", ref });
		expect(await second).toEqual({ kind: "funded", ref });
		await cleanup({ mode: "drain", control: fixtureControl() });
	});

	it("retains ambiguous funding until a late terminal event, without another send", async () => {
		const { context, hooks } = setup();
		context.submitMaintenance.mockImplementation(async (input) => {
			throw new SubmissionUnknownError({
				outcome: "unknown",
				ref: fixtureRef({ operationId: input.operationId }),
				reason: "broadcast-budget",
			});
		});
		const cleanup = autoFund(context, options)!;
		const first = await hooks().onFundingRequired(request());
		expect(first.kind).toBe("unknown");
		expect(await hooks().onFundingRequired(request())).toEqual(first);
		expect(context.submitMaintenance).toHaveBeenCalledOnce();
		if (first.kind !== "unknown")
			throw new InvalidTransactionError({ field: "test.outcome", reason: "invalid" });
		const observer = context.observe.mock.calls.find(([event]) => event === "confirmed")![1];
		await observer({ ...finalEvent(first.ref), late: true });
		await hooks().onFundingRequired(request());
		expect(context.submitMaintenance).toHaveBeenCalledTimes(2);
		await cleanup({ mode: "cancel", control: fixtureControl() });
	});

	it("keeps accepted funding unknown after a confirmation timeout", async () => {
		const { context, hooks } = setup();
		context.waitForConfirmation.mockImplementation(async (ref) => {
			throw new SubmissionUnknownError({ outcome: "unknown", ref, reason: "wait-timeout" });
		});
		const cleanup = autoFund(context, options)!;
		expect((await hooks().onFundingRequired(request())).kind).toBe("unknown");
		expect((await hooks().onFundingRequired(request())).kind).toBe("unknown");
		expect(context.submitMaintenance).toHaveBeenCalledOnce();
		await cleanup({ mode: "cancel", control: fixtureControl() });
	});

	it("cancel cleanup aborts a non-cooperative confirmation waiter and unregisters once", async () => {
		const { context, hooks, unregister } = setup();
		context.waitForConfirmation.mockImplementation(() => new Promise(() => {}));
		const cleanup = autoFund(context, options)!;
		const pending = hooks().onFundingRequired(request());
		await Promise.resolve();
		await Promise.resolve();
		await cleanup({ mode: "cancel", control: fixtureControl() });
		expect((await pending).kind).toBe("unknown");
		await cleanup({ mode: "cancel", control: fixtureControl() });
		expect(unregister).toHaveBeenCalledTimes(3);
		expect((await hooks().onFundingRequired(request())).kind).toBe("reject");
	});

	it("bounds drain cleanup when maintenance submission does not cooperate", async () => {
		const clock = new FakeClock();
		const { context, hooks } = setup();
		let resolveSubmission!: (ref: SubmissionRef) => void;
		context.submitMaintenance.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveSubmission = resolve;
				}),
		);
		const cleanup = autoFund(context, options)!;
		const source = request();
		const remove = vi.spyOn(source.control.signal, "removeEventListener");
		const pending = hooks().onFundingRequired(source);
		await Promise.resolve();
		const closing = new DefaultCancellationFactory({ clock }).create({ deadlineMs: 10 });
		const result = cleanup({ mode: "drain", control: closing.control });
		const rejected = expect(result).rejects.toBeInstanceOf(DeadlineExceededError);
		clock.advance(10);
		await rejected;
		expect(clock.pendingSleeps()).toBe(0);
		expect(remove).toHaveBeenCalled();
		resolveSubmission(
			fixtureRef({ operationId: context.submitMaintenance.mock.calls[0]![0].operationId }),
		);
		expect((await pending).kind).toBe("unknown");
		expect(context.waitForConfirmation).not.toHaveBeenCalled();
	});

	it("copies funding options and clears a cancelled job before it submits", async () => {
		const { context, hooks } = setup();
		const settings = { ...options };
		const cleanup = autoFund(context, settings)!;
		settings.refundAmountWei = 1_000n;
		const parent = new AbortController();
		const pending = hooks().onFundingRequired({
			...request(),
			control: fixtureControl({ signal: parent.signal }),
		});
		const rejected = expect(pending).resolves.toMatchObject({ kind: "reject" });
		parent.abort();
		await rejected;
		await Promise.resolve();
		await Promise.resolve();
		expect(context.submitMaintenance).not.toHaveBeenCalled();
		expect((await hooks().onFundingRequired(request())).kind).toBe("funded");
		expect(context.submitMaintenance.mock.calls[0]![0].request.value).toBe(20n);
		await cleanup({ mode: "cancel", control: fixtureControl() });
	});

	it("validates options and limits configured destinations", async () => {
		const { context, hooks } = setup();
		expect(() => autoFund(context)).toThrow(ConfigurationError);
		expect(() => autoFund(context, { ...options, refundAmountWei: 0n })).toThrow(
			ConfigurationError,
		);
		expect(() => autoFund(context, { ...options, destinations: "bad" as unknown as [] })).toThrow(
			ConfigurationError,
		);
		const cleanup = autoFund(context, {
			...options,
			destinations: ["0x2222222222222222222222222222222222222222"],
		})!;
		expect((await hooks().onFundingRequired(request())).kind).toBe("reject");
		expect(context.submitMaintenance).not.toHaveBeenCalled();
		await cleanup({ mode: "cancel", control: fixtureControl() });
	});
});
