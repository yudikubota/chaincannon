import type { RpcBreakerState, RpcHealthTransition } from "../interfaces/rpc-health.js";
import { addOutcome, type DecayedCounts, decay, newCounts } from "./rpc-health-cell.js";

/** Endpoint breaker for transport faults; docs/design/provider-health.md §4. */

const REOPEN_ESCALATE_MS = 60_000;
const EXPONENT_RESET_MS = 120_000;
const FLAP_WINDOW_MS = 60_000;
const FLAP_OPENS = 3;
const RATIO_OPEN = 0.5;
const RATIO_MIN_SAMPLES = 4;
const RAMP_FLOOR = 0.1;
/** Successful light probes after which a half-open endpoint may carry sends again. */
export const SEND_REQUALIFY_PROBES = 2;
/** A probe that ended without a verdict holds the slot this long, so probing cannot hot-loop. */
export const PROBE_RECHECK_MS = 100;
/** Slot hold after a probe answered with a transient error (-32603, -32005, backend error). */
export const PROBE_TRANSIENT_BACKOFF_MS = 1_000;

export interface BreakerConfig {
	readonly halfLifeMs: number;
	readonly breakerWindowMs: number;
	readonly openBaseMs: number;
	readonly cooldownMs: number;
	readonly maxCooldownMs: number;
	readonly rampMs: number;
	readonly halfOpenSuccesses: number;
}

export interface EndpointBreaker {
	state: RpcBreakerState;
	readonly counts: DecayedCounts;
	consecutive: number;
	lastHardAtMs: number;
	openUntilMs: number;
	closedAtMs: number;
	exponent: number;
	recentOpens: number[];
	openCount: number;
	probeUntilMs: number;
	probeSuccesses: number;
	parkedUntilMs: number;
	lastTransitionAtMs: number;
}

/** When the outcome's request started; earlier requests belong to the previous breaker phase. */
export interface BreakerOutcome {
	readonly nowMs: number;
	readonly startedAtMs: number;
	readonly probe?: boolean;
}

export type BreakerAvailability =
	| { readonly ok: true; readonly probe: boolean }
	| { readonly ok: false; readonly retryAtMs: number };

export function newBreaker(nowMs: number): EndpointBreaker {
	return {
		state: "closed",
		counts: newCounts(nowMs),
		consecutive: 0,
		lastHardAtMs: Number.NEGATIVE_INFINITY,
		openUntilMs: 0,
		closedAtMs: Number.NEGATIVE_INFINITY,
		exponent: 0,
		recentOpens: [],
		openCount: 0,
		probeUntilMs: 0,
		probeSuccesses: 0,
		parkedUntilMs: 0,
		lastTransitionAtMs: Number.NEGATIVE_INFINITY,
	};
}

/** Moves an expired open breaker to half-open; lazy, so no timers are needed. */
export function refreshBreaker(
	breaker: EndpointBreaker,
	nowMs: number,
): RpcHealthTransition | undefined {
	if (breaker.state !== "open" || breaker.openUntilMs > nowMs) return undefined;
	breaker.state = "half-open";
	breaker.probeSuccesses = 0;
	breaker.probeUntilMs = 0;
	breaker.lastTransitionAtMs = breaker.openUntilMs;
	return "breaker-half-open";
}

export function breakerAvailability(
	breaker: EndpointBreaker,
	nowMs: number,
	forSend: boolean,
): BreakerAvailability {
	if (breaker.parkedUntilMs > nowMs) return { ok: false, retryAtMs: breaker.parkedUntilMs };
	if (breaker.state === "closed") return { ok: true, probe: false };
	if (breaker.state === "open") return { ok: false, retryAtMs: breaker.openUntilMs };
	if (forSend && breaker.probeSuccesses >= SEND_REQUALIFY_PROBES) return { ok: true, probe: false };
	if (forSend || breaker.probeUntilMs > nowMs)
		return { ok: false, retryAtMs: Math.max(nowMs, breaker.probeUntilMs) };
	return { ok: true, probe: true };
}

export function breakerHardFailure(
	breaker: EndpointBreaker,
	config: BreakerConfig,
	outcome: BreakerOutcome,
): RpcHealthTransition | undefined {
	const { nowMs } = outcome;
	addOutcome(breaker.counts, { nowMs, halfLifeMs: config.halfLifeMs, bad: 1 });
	if (outcome.probe) breaker.probeUntilMs = 0;
	// Requests in flight when the breaker last moved count once; they never escalate or shorten it.
	if (breaker.state === "open" || outcome.startedAtMs < breaker.lastTransitionAtMs)
		return undefined;
	breaker.consecutive =
		nowMs - breaker.lastHardAtMs <= config.breakerWindowMs ? breaker.consecutive + 1 : 1;
	breaker.lastHardAtMs = nowMs;
	if (breaker.state === "half-open") {
		breaker.exponent++;
		return openBreaker(breaker, config, nowMs, false);
	}
	if (!shouldOpen(breaker, config, nowMs)) return undefined;
	const sinceClose = nowMs - breaker.closedAtMs;
	if (sinceClose < REOPEN_ESCALATE_MS) breaker.exponent++;
	else if (sinceClose >= EXPONENT_RESET_MS) breaker.exponent = 0;
	return openBreaker(breaker, config, nowMs, true);
}

export function breakerSuccess(
	breaker: EndpointBreaker,
	config: BreakerConfig,
	outcome: BreakerOutcome,
): RpcHealthTransition | undefined {
	addOutcome(breaker.counts, { nowMs: outcome.nowMs, halfLifeMs: config.halfLifeMs, bad: 0 });
	if (outcome.startedAtMs < breaker.lastTransitionAtMs) return undefined;
	if (breaker.state === "closed") {
		breaker.consecutive = 0;
		return undefined;
	}
	if (breaker.state !== "half-open" || !outcome.probe) return undefined;
	breaker.probeUntilMs = 0;
	breaker.probeSuccesses++;
	if (breaker.probeSuccesses < config.halfOpenSuccesses) return undefined;
	breaker.state = "closed";
	breaker.consecutive = 0;
	breaker.closedAtMs = outcome.nowMs;
	breaker.lastTransitionAtMs = outcome.nowMs;
	return "breaker-closed";
}

/** A probe that ends without a verdict (cancelled, transient, rate-limited) frees the slot at `retryAtMs`. */
export function releaseProbe(breaker: EndpointBreaker, retryAtMs: number): void {
	breaker.probeUntilMs = retryAtMs;
}

export function claimProbe(breaker: EndpointBreaker, untilMs: number): void {
	breaker.probeUntilMs = untilMs;
}

/** Linear 0.1 -> 1 over rampMs after the breaker closes. */
export function rampFactor(breaker: EndpointBreaker, config: BreakerConfig, nowMs: number): number {
	if (breaker.state !== "closed") return RAMP_FLOOR;
	const elapsed = nowMs - breaker.closedAtMs;
	if (!Number.isFinite(elapsed) || elapsed >= config.rampMs) return 1;
	return RAMP_FLOOR + (1 - RAMP_FLOOR) * (elapsed / config.rampMs);
}

function shouldOpen(breaker: EndpointBreaker, config: BreakerConfig, nowMs: number): boolean {
	if (breaker.consecutive >= 2) return true;
	if (nowMs - breaker.closedAtMs < config.rampMs) return true;
	const counts = decay(breaker.counts, nowMs, config.halfLifeMs);
	const total = counts.good + counts.bad;
	return total >= RATIO_MIN_SAMPLES && counts.bad / total >= RATIO_OPEN;
}

/** Only opens from closed count as flaps; failed probes in one outage just double the window. */
function openBreaker(
	breaker: EndpointBreaker,
	config: BreakerConfig,
	nowMs: number,
	fromClosed: boolean,
): RpcHealthTransition {
	breaker.recentOpens = breaker.recentOpens.filter((at) => nowMs - at < FLAP_WINDOW_MS);
	const flapping = fromClosed && breaker.recentOpens.length >= FLAP_OPENS;
	const base = Math.min(config.cooldownMs, config.openBaseMs);
	const duration = flapping
		? config.maxCooldownMs
		: Math.min(config.maxCooldownMs, base * 2 ** Math.min(breaker.exponent, 20));
	if (fromClosed) breaker.recentOpens.push(nowMs);
	breaker.openCount++;
	breaker.state = "open";
	breaker.openUntilMs = nowMs + duration;
	breaker.probeSuccesses = 0;
	breaker.probeUntilMs = 0;
	breaker.lastTransitionAtMs = nowMs;
	return "breaker-open";
}
