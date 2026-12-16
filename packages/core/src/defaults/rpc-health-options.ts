import { DEFAULT_RPC_HEALTH } from "../defaults-constants.js";
import { ConfigurationError } from "../error-config.js";
import type { RpcHealthOptions } from "../interfaces/rpc-health.js";

type DurationField = Exclude<keyof RpcHealthOptions, "enabled" | "halfOpenSuccesses">;

/** Durations that must be positive; a zero here divides by zero or never opens/limits. */
const POSITIVE_MS: readonly DurationField[] = [
	"halfLifeMs",
	"breakerWindowMs",
	"openBaseMs",
	"readLimitCapMs",
	"sendLimitCapMs",
];
/** Durations where zero is meaningful (no ramp, no re-pin spacing). */
const NON_NEGATIVE_MS: readonly DurationField[] = ["rampMs", "repinIntervalMs"];

/** Merges defined overrides onto DEFAULT_RPC_HEALTH; throws ConfigurationError on an unusable value. */
export function resolveHealthOptions(overrides?: Partial<RpcHealthOptions>): RpcHealthOptions {
	const provided = Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined);
	const health = { ...DEFAULT_RPC_HEALTH, ...Object.fromEntries(provided) } as RpcHealthOptions;
	if (typeof health.enabled !== "boolean") invalid("enabled");
	for (const field of POSITIVE_MS)
		if (!(finite(health[field]) && health[field] > 0)) invalid(field);
	for (const field of NON_NEGATIVE_MS)
		if (!(finite(health[field]) && health[field] >= 0)) invalid(field);
	if (!Number.isSafeInteger(health.halfOpenSuccesses) || health.halfOpenSuccesses < 1)
		invalid("halfOpenSuccesses");
	return health;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function invalid(field: keyof RpcHealthOptions): never {
	throw new ConfigurationError({ field: `health.${field}`, reason: "invalid" });
}
