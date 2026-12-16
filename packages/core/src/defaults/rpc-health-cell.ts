/** Per endpoint x capability signals; docs/design/provider-health.md §2. Pure, clock-driven, no timers. */

export const RATE_LIMIT_DEFAULT_MS = 1_000;
export const RATE_LIMIT_MIN_MS = 250;
export const RATE_LIMIT_STREAK_RESET_MS = 10_000;
export const TRANSIENT_WEIGHT = 0.3;
export const RATE_LIMIT_WEIGHT = 0.5;
/** Pause of a cell whose read share expired on a heavy method: slowness, not an endpoint fault. */
export const SLOW_CELL_PAUSE_MS = 10_000;
/** Latency older than this is no verdict: the cell scores as cold until new samples arrive. */
export const LATENCY_STALE_MS = 60_000;
const SRTT_ALPHA = 1 / 8;
const RTTVAR_BETA = 1 / 4;

/** Exponentially decayed good/bad counts; `atMs` is the last decay time. */
export interface DecayedCounts {
	good: number;
	bad: number;
	atMs: number;
}

export interface HealthCell {
	readonly counts: DecayedCounts;
	srttMs?: number;
	rttvarMs: number;
	samples: number;
	lastSampleAtMs: number;
	limitedUntilMs: number;
	limitStreak: number;
	lastLimitAtMs: number;
	rateLimitHits: number;
	requests: number;
}

export interface RateLimitHit {
	readonly nowMs: number;
	readonly startedAtMs: number;
	readonly retryAfterMs?: number;
	readonly capMs: number;
	readonly halfLifeMs: number;
}

export function newCounts(nowMs: number): DecayedCounts {
	return { good: 0, bad: 0, atMs: nowMs };
}

export function newCell(nowMs: number): HealthCell {
	return {
		counts: newCounts(nowMs),
		rttvarMs: 0,
		samples: 0,
		lastSampleAtMs: Number.NEGATIVE_INFINITY,
		limitedUntilMs: 0,
		limitStreak: 0,
		lastLimitAtMs: Number.NEGATIVE_INFINITY,
		rateLimitHits: 0,
		requests: 0,
	};
}

/** value *= 0.5^(dt / halfLife), applied lazily on access. */
export function decay(counts: DecayedCounts, nowMs: number, halfLifeMs: number): DecayedCounts {
	const elapsed = nowMs - counts.atMs;
	if (elapsed <= 0) return counts;
	const factor = 0.5 ** (elapsed / halfLifeMs);
	counts.good *= factor;
	counts.bad *= factor;
	counts.atMs = nowMs;
	return counts;
}

export function addOutcome(
	counts: DecayedCounts,
	outcome: { readonly nowMs: number; readonly halfLifeMs: number; readonly bad: number },
): void {
	decay(counts, outcome.nowMs, outcome.halfLifeMs);
	if (outcome.bad > 0) counts.bad += outcome.bad;
	else counts.good += 1;
}

/** RFC 6298 smoothing; a censored sample (request abandoned after t ms) is fed as t. */
export function recordLatency(cell: HealthCell, sampleMs: number, nowMs: number): void {
	const sample = Math.max(0, sampleMs);
	cell.samples++;
	cell.lastSampleAtMs = nowMs;
	if (cell.srttMs === undefined) {
		cell.srttMs = sample;
		cell.rttvarMs = sample / 2;
		return;
	}
	cell.rttvarMs = (1 - RTTVAR_BETA) * cell.rttvarMs + RTTVAR_BETA * Math.abs(cell.srttMs - sample);
	cell.srttMs = (1 - SRTT_ALPHA) * cell.srttMs + SRTT_ALPHA * sample;
}

/** Forgets the latency verdict, e.g. once a breaker closes after an outage that inflated it. */
export function resetLatency(cell: HealthCell): void {
	cell.srttMs = undefined;
	cell.rttvarMs = 0;
	cell.samples = 0;
}

/** Extends the cell pause to `untilMs`; true when the cell was not already paused. */
export function pauseCell(cell: HealthCell, nowMs: number, untilMs: number): boolean {
	const started = cell.limitedUntilMs <= nowMs;
	cell.limitedUntilMs = Math.max(cell.limitedUntilMs, untilMs);
	return started;
}

export function p95Estimate(cell: HealthCell): number | undefined {
	return cell.srttMs === undefined ? undefined : cell.srttMs + 2 * cell.rttvarMs;
}

/** limitedUntil = max(Retry-After, 250 ms) * 2^k; a hit from a request started before the previous hit does not escalate. Returns true when a new streak starts. */
export function recordRateLimit(cell: HealthCell, hit: RateLimitHit): boolean {
	const quietSince = Math.max(cell.lastLimitAtMs, cell.limitedUntilMs);
	if (hit.nowMs - quietSince > RATE_LIMIT_STREAK_RESET_MS) cell.limitStreak = 0;
	const burst = cell.limitStreak > 0 && hit.startedAtMs <= cell.lastLimitAtMs;
	const exponent = burst ? cell.limitStreak - 1 : cell.limitStreak;
	if (!burst) cell.limitStreak++;
	const base = Math.max(RATE_LIMIT_MIN_MS, hit.retryAfterMs ?? RATE_LIMIT_DEFAULT_MS);
	const duration = Math.min(hit.capMs, base * 2 ** Math.min(exponent, 20));
	cell.limitedUntilMs = Math.max(cell.limitedUntilMs, hit.nowMs + duration);
	cell.lastLimitAtMs = hit.nowMs;
	cell.rateLimitHits++;
	addOutcome(cell.counts, { nowMs: hit.nowMs, halfLifeMs: hit.halfLifeMs, bad: RATE_LIMIT_WEIGHT });
	return !burst && exponent === 0;
}
