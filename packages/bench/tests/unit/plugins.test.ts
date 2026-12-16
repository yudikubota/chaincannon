import { performance } from "node:perf_hooks";
import type { GasEvaluation, GasPolicy, PluginContext, ResolvedFees } from "@chaincannon/core";
import type { AdvancedLifecycleEventMap as LifecycleEventMap } from "@chaincannon/core/advanced";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleReporter } from "../../src/plugins/console-reporter.js";
import { adaptiveGas } from "../../src/plugins/gas-adaptive.js";
import { budgetGas } from "../../src/plugins/gas-budget.js";
import { scheduledGas } from "../../src/plugins/gas-scheduled.js";
import { metricsExport } from "../../src/plugins/metrics-export.js";
import { progressBar } from "../../src/plugins/progress-bar.js";
import type { ProgressSnapshot } from "../../src/types.js";

const address = "0x1234567890abcdef1234567890abcdef12345678" as const;
const hash = `0x${"a".repeat(64)}` as `0x${string}`;
const baseFees: ResolvedFees = { type: "legacy", gasPrice: 5_000_000_000n };

function evaluation(
	fees: ResolvedFees = baseFees,
	overrides: Partial<GasEvaluation> = {},
): GasEvaluation {
	const cap = fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
	return {
		operationId: "op-1",
		phase: "initial",
		proposed: { chainId: 1, address, to: address, value: 0n, data: "0x", gas: 21_000n, fees },
		quote: { fees, blockNumber: 1, blockHash: hash, quotedAtMs: 0, expiresAtMs: 1000 },
		executionFeeBoundWei: 21_000n * cap,
		control: { signal: new AbortController().signal, deadlineMs: Infinity },
		...overrides,
	};
}

function pluginContext() {
	const policies: GasPolicy[] = [];
	const observers = new Map<string, (event: unknown) => void | Promise<void>>();
	const registerGasPolicy = vi.fn((policy: GasPolicy) => {
		policies.push(policy);
		return vi.fn();
	});
	const observe = vi.fn((event: string, observer: (event: unknown) => void | Promise<void>) => {
		observers.set(event, observer);
		return () => observers.delete(event);
	});
	const context = { registerGasPolicy, observe } as unknown as PluginContext;
	return { context, policies, observers, registerGasPolicy, observe };
}

function progressSnapshot(): ProgressSnapshot {
	const latency = { min: 1, p50: 20, p95: 80, p99: 150, max: 200, avg: 30, count: 10 };
	return {
		elapsed: 10,
		currentPhase: 0,
		targetRate: 50,
		submitted: 100,
		confirmed: 90,
		inFlight: 5,
		inFlightPeak: 10,
		failed: 5,
		reverted: 3,
		dropped: 2,
		currentTps: 9,
		submissionLatency: latency,
		inclusionLatency: latency,
		finalityLatency: latency,
		endToEndLatency: latency,
		gasUsed: latency,
		errors: { rpc: 2 },
	};
}

afterEach(() => vi.restoreAllMocks());

describe("gas policies", () => {
	it("requires options and unregisters on cleanup", () => {
		const mock = pluginContext();
		expect(() => adaptiveGas(mock.context)).toThrow();
		expect(() => budgetGas(mock.context)).toThrow();
		expect(() => scheduledGas(mock.context)).toThrow();
		const cleanup = budgetGas(mock.context, { totalBudget: 100n });
		const unregister = mock.registerGasPolicy.mock.results[0]?.value;
		cleanup?.({ mode: "drain", control: evaluation().control });
		expect(unregister).toHaveBeenCalledOnce();
	});

	it("adaptiveGas raises legacy gas price to its floor", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { minGasPrice: 2_000_000_000n });
		const decision = mock.policies[0]?.evaluate(
			evaluation({ type: "legacy", gasPrice: 500_000_000n }),
		);
		expect(decision).toEqual({
			action: "approve",
			fees: { type: "legacy", gasPrice: 2_000_000_000n },
		});
	});

	it("adaptiveGas applies a floor when quoted gas price is zero", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { minGasPrice: 1_000_000_000n });
		expect(mock.policies[0]?.evaluate(evaluation({ type: "legacy", gasPrice: 0n }))).toEqual({
			action: "approve",
			fees: { type: "legacy", gasPrice: 1_000_000_000n },
		});
	});

	it("adaptiveGas preserves EIP-1559 fee shape", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { minGasPrice: 4_000_000_000n });
		const fees: ResolvedFees = {
			type: "eip1559",
			maxFeePerGas: 2_000_000_000n,
			maxPriorityFeePerGas: 1_000_000_000n,
		};
		expect(mock.policies[0]?.evaluate(evaluation(fees))).toEqual({
			action: "approve",
			fees: { type: "eip1559", maxFeePerGas: 4_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n },
		});
	});

	it("adaptiveGas defers above its ceiling and leaves replacement bump intact", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { maxGasPrice: 10_000_000_000n });
		expect(
			mock.policies[0]?.evaluate(evaluation({ type: "legacy", gasPrice: 20_000_000_000n })),
		).toMatchObject({ action: "defer", waitMs: 2000 });
		expect(mock.policies[0]?.evaluate(evaluation(baseFees, { phase: "replacement" }))).toEqual({
			action: "approve",
		});
	});

	it("adaptiveGas rejects a proposed replacement above the ceiling", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { minGasPrice: 0n, maxGasPrice: 10n });
		const proposed = {
			...evaluation().proposed,
			fees: { type: "legacy", gasPrice: 20n } as const,
		};
		const input = evaluation({ type: "legacy", gasPrice: 5n }, { phase: "replacement", proposed });
		expect(mock.policies[0]?.evaluate(input)).toMatchObject({ action: "reject" });
	});

	it("adaptiveGas respects a fee override already proposed by another policy", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { minGasPrice: 7_000_000_000n });
		const proposed = {
			...evaluation().proposed,
			fees: { type: "legacy", gasPrice: 6_000_000_000n } as const,
		};
		expect(mock.policies[0]?.evaluate(evaluation(baseFees, { proposed }))).toEqual({
			action: "approve",
		});
	});

	it("adaptiveGas raises price after low TPS confirmations", () => {
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const mock = pluginContext();
		adaptiveGas(mock.context, { targetTps: 1000, evaluateEveryN: 1, adjustmentFactor: 0.5 });
		const policy = mock.policies[0];
		now += 10_000;
		policy?.onConfirmed?.({ operationId: "op-1", gasUsed: 21_000n, effectiveGasPrice: 1n });
		expect(policy?.evaluate(evaluation())).toEqual({
			action: "approve",
			fees: { type: "legacy", gasPrice: 7_500_000_000n },
		});
	});

	it("adaptiveGas raises price when confirmed latency exceeds target", () => {
		const mock = pluginContext();
		adaptiveGas(mock.context, { targetLatencyMs: 1000, evaluateEveryN: 1, adjustmentFactor: 0.5 });
		const event = {
			latency: { endToEndLatencyMs: 2000 },
		} as unknown as LifecycleEventMap["confirmed"];
		mock.observers.get("confirmed")?.(event);
		mock.policies[0]?.onConfirmed?.({
			operationId: "op-1",
			gasUsed: 21_000n,
			effectiveGasPrice: 1n,
		});
		expect(mock.policies[0]?.evaluate(evaluation())).toEqual({
			action: "approve",
			fees: { type: "legacy", gasPrice: 7_500_000_000n },
		});
	});

	it("budgetGas uses the execution fee bound and counts a settlement once", () => {
		const mock = pluginContext();
		budgetGas(mock.context, { totalBudget: 50_000n });
		const policy = mock.policies[0];
		expect(policy?.evaluate(evaluation(baseFees, { executionFeeBoundWei: 40_000n }))).toEqual({
			action: "approve",
		});
		const settlement = { operationId: "op-1", gasUsed: 30n, effectiveGasPrice: 1000n };
		policy?.onConfirmed?.(settlement);
		policy?.onConfirmed?.(settlement);
		expect(policy?.evaluate(evaluation(baseFees, { executionFeeBoundWei: 25_000n }))).toMatchObject(
			{ action: "reject" },
		);
	});

	it("budgetGas reserves concurrent approvals and releases failed operations", () => {
		const mock = pluginContext();
		budgetGas(mock.context, { totalBudget: 100n });
		const first = evaluation(baseFees, { operationId: "first", executionFeeBoundWei: 70n });
		const second = evaluation(baseFees, { operationId: "second", executionFeeBoundWei: 50n });
		expect(mock.policies[0]?.evaluate(first)).toEqual({ action: "approve" });
		expect(mock.policies[0]?.evaluate(first)).toEqual({ action: "approve" });
		expect(mock.policies[0]?.evaluate(second)).toMatchObject({ action: "reject" });
		mock.observers.get("submissionFailed")?.({ entry: { operationId: "first" } });
		expect(mock.policies[0]?.evaluate(second)).toEqual({ action: "approve" });
	});

	it("budgetGas retains a dropped operation's reservation for late settlement", () => {
		const mock = pluginContext();
		budgetGas(mock.context, { totalBudget: 100n });
		const first = evaluation(baseFees, { operationId: "first", executionFeeBoundWei: 80n });
		const second = evaluation(baseFees, { operationId: "second", executionFeeBoundWei: 80n });
		expect(mock.policies[0]?.evaluate(first)).toEqual({ action: "approve" });
		mock.observers.get("dropped")?.({ entry: { operationId: "first" } });
		expect(mock.policies[0]?.evaluate(second)).toMatchObject({ action: "reject" });
		mock.policies[0]?.onConfirmed?.({
			operationId: "first",
			gasUsed: 50n,
			effectiveGasPrice: 1n,
		});
		expect(mock.policies[0]?.evaluate(second)).toMatchObject({ action: "reject" });
	});

	it("budgetGas can defer and reports low remaining budget", () => {
		const mock = pluginContext();
		const onLowBudget = vi.fn();
		budgetGas(mock.context, { totalBudget: 100n, pauseOnLowBudget: true, onLowBudget });
		const policy = mock.policies[0];
		policy?.onConfirmed?.({ operationId: "op-1", gasUsed: 95n, effectiveGasPrice: 1n });
		expect(policy?.evaluate(evaluation(baseFees, { executionFeeBoundWei: 10n }))).toMatchObject({
			action: "defer",
			waitMs: 10_000,
		});
		expect(onLowBudget).toHaveBeenCalledWith(5n, 95n);
	});

	it("scheduledGas uses the matching hour and defers high fees", () => {
		const mock = pluginContext();
		const hour = new Date().getUTCHours();
		scheduledGas(mock.context, {
			schedule: [{ startHour: hour, endHour: (hour + 1) % 24, maxGasPrice: 10_000_000_000n }],
			defaultMaxGasPrice: 1n,
		});
		expect(mock.policies[0]?.evaluate(evaluation())).toEqual({ action: "approve" });
		expect(
			mock.policies[0]?.evaluate(evaluation({ type: "legacy", gasPrice: 20_000_000_000n })),
		).toMatchObject({ action: "defer", waitMs: 10_000 });
	});
});

describe("observer plugins", () => {
	it("consoleReporter registers lifecycle observers without exposing endpoint URLs", () => {
		const mock = pluginContext();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		consoleReporter(mock.context, { showConfirmations: true });
		const event = {
			operationId: "op-1",
			hash,
			finality: { receipt: { blockNumber: 42, gasUsed: 21_000n } },
			latency: { endToEndLatencyMs: 123 },
			endpoint: { endpointLabel: "public-rpc" },
		} as unknown as LifecycleEventMap["confirmed"];
		mock.observers.get("confirmed")?.(event);
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0]?.[0]).toContain("#42");
		expect(log.mock.calls[0]?.[0]).not.toContain("http");
	});

	it("metricsExport maps progress fields and unregisters", () => {
		const onMetrics = vi.fn();
		let observer: ((snap: ProgressSnapshot) => void | Promise<void>) | undefined;
		const unregister = vi.fn();
		const cleanup = metricsExport.setup(
			{
				observeProgress: (next) => {
					observer = next;
					return unregister;
				},
			},
			{ onMetrics },
		);
		observer?.(progressSnapshot());
		expect(onMetrics).toHaveBeenCalledWith(
			expect.objectContaining({
				submitted: 100,
				confirmed: 90,
				submissionLatencyP99: 150,
				errors: { rpc: 2 },
			}),
		);
		cleanup?.();
		expect(unregister).toHaveBeenCalledOnce();
	});

	it("progressBar writes counters and a newline on cleanup", () => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		let observer: ((snap: ProgressSnapshot) => void | Promise<void>) | undefined;
		const cleanup = progressBar.setup(
			{
				observeProgress: (next) => {
					observer = next;
					return vi.fn();
				},
			},
			{ total: 180 },
		);
		observer?.(progressSnapshot());
		expect(write.mock.calls[0]?.[0]).toContain("50.0%");
		expect(write.mock.calls[0]?.[0]).toContain("Sub: 100");
		cleanup?.();
		expect(write.mock.calls.at(-1)?.[0]).toBe("\n");
	});
});
