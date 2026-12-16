import { describe, expect, it } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { resolveHealthOptions } from "../../src/defaults/rpc-health-options.js";
import { DEFAULT_RPC_HEALTH } from "../../src/defaults-constants.js";
import { ConfigurationError } from "../../src/error-config.js";
import type { RpcHealthOptions } from "../../src/interfaces/rpc-health.js";
import { FakeClock } from "../support/fake-clock.js";

describe("resolveHealthOptions", () => {
	it("returns the defaults when nothing is overridden", () => {
		expect(resolveHealthOptions()).toEqual(DEFAULT_RPC_HEALTH);
		expect(resolveHealthOptions({ openBaseMs: undefined })).toEqual(DEFAULT_RPC_HEALTH);
	});

	it("accepts zero ramp and zero re-pin spacing", () => {
		expect(resolveHealthOptions({ rampMs: 0, repinIntervalMs: 0 })).toMatchObject({
			rampMs: 0,
			repinIntervalMs: 0,
		});
	});

	it.each<[string, Partial<RpcHealthOptions>]>([
		["openBaseMs", { openBaseMs: 0 }],
		["halfOpenSuccesses", { halfOpenSuccesses: 0 }],
		["halfOpenSuccesses", { halfOpenSuccesses: 1.5 }],
		["halfLifeMs", { halfLifeMs: Number.NaN }],
		["breakerWindowMs", { breakerWindowMs: Number.POSITIVE_INFINITY }],
		["readLimitCapMs", { readLimitCapMs: -1 }],
		["sendLimitCapMs", { sendLimitCapMs: 0 }],
		["rampMs", { rampMs: -1 }],
		["repinIntervalMs", { repinIntervalMs: Number.NaN }],
		["enabled", { enabled: "yes" as unknown as boolean }],
	])("rejects an invalid %s", (field, overrides) => {
		let caught: unknown;
		try {
			resolveHealthOptions(overrides);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigurationError);
		expect((caught as ConfigurationError).details).toEqual({
			field: `health.${field}`,
			reason: "invalid",
		});
	});

	it("is enforced by the executor constructor", () => {
		expect(
			() =>
				new DefaultRpcExecutor({
					clock: new FakeClock(),
					endpoints: [{ endpointId: "only", url: "https://only.example" }],
					requestTimeoutMs: 1_000,
					cooldownMs: 30_000,
					maxCooldownMs: 300_000,
					readMaxAttempts: 1,
					health: { openBaseMs: 0 },
				}),
		).toThrow(ConfigurationError);
	});
});
