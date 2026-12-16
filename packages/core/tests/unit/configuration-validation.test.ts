import { describe, expect, it } from "vitest";
import type { AdvancedChainCannonConfig } from "../../src/advanced-config.js";
import { MaxGasPolicy } from "../../src/defaults/max-gas-policy.js";
import { DefaultTransactionPreparer } from "../../src/defaults/transaction-preparer.js";
import { ConfigurationError } from "../../src/error-classes.js";
import { AdvancedChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { resolveConfig } from "../../src/lifecycle/setup.js";
import { lifecycleFixture } from "./lifecycle-fixture.js";

describe("configuration validation", () => {
	it("rejects empty endpoints and duplicate endpoint IDs before initialization", () => {
		const { config } = lifecycleFixture();
		expect(() => new AdvancedChainCannon({ ...config, rpcEndpoints: [] })).toThrow(
			ConfigurationError,
		);
		expect(
			() =>
				new AdvancedChainCannon({
					...config,
					rpcEndpoints: [config.rpcEndpoints[0], config.rpcEndpoints[0]],
				}),
		).toThrow(ConfigurationError);
	});

	it("rejects unsafe fee-bump and gas-buffer basis points", () => {
		const { config } = lifecycleFixture();
		expect(() => new AdvancedChainCannon({ ...config, replacement: { bumpBps: 10_999n } })).toThrow(
			ConfigurationError,
		);
		expect(() => new AdvancedChainCannon({ ...config, gasLimitMultiplierBps: 9_999n })).toThrow(
			ConfigurationError,
		);
		expect(
			() =>
				new AdvancedChainCannon({
					...config,
					replacement: { bumpBps: 11_000n },
					gasLimitMultiplierBps: 10_000n,
				}),
		).not.toThrow();
	});

	it("rejects invalid plugin limit types with ConfigurationError", () => {
		expect(() => new MaxGasPolicy({ maxFeePerGasWei: -1n })).toThrow(ConfigurationError);
	});

	it("validates nested numeric types and preserves defaults when overrides are undefined", () => {
		const { config } = lifecycleFixture();
		for (const overrides of [
			{ broadcastRetry: { maxInvocations: true } },
			{ broadcastRetry: { maxInvocations: 1n } },
			{ replacement: { afterMs: true } },
			{ estimateCache: { maxEntries: 1n } },
		]) {
			expect(
				() =>
					new AdvancedChainCannon({
						...config,
						...overrides,
					} as unknown as AdvancedChainCannonConfig),
			).toThrow(ConfigurationError);
		}
		const resolved = resolveConfig({ ...config, broadcastRetry: { timeoutMs: undefined } });
		expect(resolved.broadcastRetry.timeoutMs).toBeGreaterThan(0);
	});

	it("validates callable injected protocols before using them", () => {
		const { config } = lifecycleFixture();
		for (const overrides of [
			{ clock: {} },
			{ gasPolicy: { evaluate: 42 } },
			{ components: { rpc: 1 } },
			{ controlHooks: [null] },
		]) {
			expect(
				() =>
					new AdvancedChainCannon({
						...config,
						...overrides,
					} as unknown as AdvancedChainCannonConfig),
			).toThrow(ConfigurationError);
		}
	});

	it("validates directly constructed preparers", () => {
		const f = lifecycleFixture();
		const options = {
			clock: f.clock,
			rpc: f.rpc,
			replacement: { afterMs: 1, maxReplacements: 1, bumpBps: 10_999n, repairIntervalMs: 1 },
			estimateCache: { enabled: false, ttlMs: 1, maxEntries: 1 },
			feeQuoteTtlMs: 1,
			gasLimitMultiplierBps: 10_000n,
		};
		expect(() => new DefaultTransactionPreparer(options)).toThrow(ConfigurationError);
		expect(
			() =>
				new DefaultTransactionPreparer({
					...options,
					replacement: { ...options.replacement, bumpBps: 11_000n, maxFeePerGasWei: -1n },
				}),
		).toThrow(ConfigurationError);
	});
});
