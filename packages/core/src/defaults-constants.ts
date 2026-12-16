import type { StartupPending } from "./lifecycle-types.js";

export const DEFAULT_STARTUP_PENDING: StartupPending = "wait";
export const DEFAULT_TRACKING_TIMEOUT_MS = 120_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_ADMISSION_TIMEOUT_MS = 120_000;
export const DEFAULT_PREPARATION_TIMEOUT_MS = 30_000;
export const DEFAULT_CONFIRMATIONS = 1;
export const DEFAULT_CONFIRMATION_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_RECEIPT_CONCURRENCY = 16;
export const DEFAULT_CLOSE_TIMEOUT_MS = 60_000;
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_RPC_COOLDOWN_MS = 30_000;
export const MAX_RPC_COOLDOWN_MS = 300_000;
export const DEFAULT_RPC_READ_MAX_ATTEMPTS = 3;
/** Provider health tunables; docs/design/provider-health.md §2-§4. */
export const DEFAULT_RPC_HEALTH = Object.freeze({
	enabled: true,
	halfLifeMs: 30_000,
	breakerWindowMs: 10_000,
	openBaseMs: 2_000,
	rampMs: 30_000,
	halfOpenSuccesses: 3,
	readLimitCapMs: 30_000,
	sendLimitCapMs: 60_000,
	repinIntervalMs: 10_000,
});
export const DEFAULT_STARTUP_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_CLOSE_MODE = "drain" as const;
export const DEFAULT_BROADCAST_MAX_INVOCATIONS = 3;
export const DEFAULT_BROADCAST_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRY_INITIAL_MS = 250;
export const DEFAULT_RETRY_MAX_MS = 5_000;
export const DEFAULT_REPAIR_INTERVAL_MS = 5_000;
export const DEFAULT_REPLACEMENT_AFTER_MS = 30_000;
export const DEFAULT_MAX_REPLACEMENTS = 3;
export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_REPLACEMENT_BUMP_BPS = 11_250n;
export const MIN_FEE_INCREASE_WEI = 1n;
export const DEFAULT_BASE_FEE_MULTIPLIER = 2n;
export const DEFAULT_GAS_LIMIT_MULTIPLIER_BPS = 12_000n;
export const DEFAULT_FEE_QUOTE_TTL_MS = 2_000;
export const DEFAULT_ESTIMATE_CACHE_ENABLED = false;
export const DEFAULT_ESTIMATE_CACHE_TTL_MS = 2_000;
export const DEFAULT_ESTIMATE_CACHE_MAX_ENTRIES = 1_024;
export const DEFAULT_MAX_IN_FLIGHT = 500;
export const DEFAULT_MAX_TRACKED_OPERATIONS = 1_000;
export const DEFAULT_MAX_QUEUED_SUBMISSIONS = 1_000;
export const DEFAULT_MAINTENANCE_SLOTS = 1;
export const DEFAULT_RETENTION_TTL_MS = 60_000;
export const DEFAULT_RETENTION_MAX_ENTRIES = 10_000;
export const DEFAULT_BENCH_HISTORY_LIMIT = 10_000;
