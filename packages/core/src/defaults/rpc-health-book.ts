import type { Clock } from "../interfaces/clock.js";
import type {
	RpcCellClass,
	RpcCellHealth,
	RpcHealthEvent,
	RpcHealthOptions,
	RpcHealthTransition,
} from "../interfaces/rpc-health.js";
import {
	type BreakerAvailability,
	breakerAvailability,
	breakerHardFailure,
	breakerSuccess,
	claimProbe,
	type EndpointBreaker,
	newBreaker,
	PROBE_RECHECK_MS,
	PROBE_TRANSIENT_BACKOFF_MS,
	rampFactor,
	refreshBreaker,
	releaseProbe,
} from "./rpc-health-breaker.js";
import {
	addOutcome,
	decay,
	type HealthCell,
	LATENCY_STALE_MS,
	newCell,
	p95Estimate,
	pauseCell,
	recordLatency,
	recordRateLimit,
	resetLatency,
	SLOW_CELL_PAUSE_MS,
	TRANSIENT_WEIGHT,
} from "./rpc-health-cell.js";
import type { HealthOutcome } from "./rpc-health-outcome.js";
import {
	availability,
	type LatencySample,
	latencyFactor,
	routingWeight,
} from "./rpc-health-score.js";
import { RPC_CELL_CLASSES } from "./rpc-method-class.js";

export interface HealthBookOptions extends RpcHealthOptions {
	readonly clock: Clock;
	readonly cooldownMs: number;
	readonly maxCooldownMs: number;
	/** A half-open probe that never reports frees its slot after this long. */
	readonly probeTtlMs: number;
	readonly onEvent?: (event: RpcHealthEvent) => void;
}

/** Issued when a request starts; outcomes of requests started before a breaker move count once. */
export interface HealthToken {
	readonly endpointId: string;
	readonly cell: RpcCellClass;
	readonly startedAtMs: number;
	readonly probe: boolean;
}

interface EndpointRecord {
	readonly breaker: EndpointBreaker;
	readonly cells: ReadonlyMap<RpcCellClass, HealthCell>;
}

/** Sole owner of per-endpoint health; docs/design/provider-health.md §1-§4. */
export class HealthBook {
	private readonly records = new Map<string, EndpointRecord>();

	constructor(
		endpointIds: readonly string[],
		private readonly options: HealthBookOptions,
	) {
		const now = options.clock.now();
		for (const id of endpointIds) {
			const cells = new Map(RPC_CELL_CLASSES.map((cell) => [cell, newCell(now)] as const));
			this.records.set(id, { breaker: newBreaker(now), cells });
		}
	}

	availability(endpointId: string, cell: RpcCellClass): BreakerAvailability {
		const now = this.options.clock.now();
		const record = this.refreshed(endpointId, now);
		const state = this.cell(record, cell);
		if (state.limitedUntilMs > now) return { ok: false, retryAtMs: state.limitedUntilMs };
		return breakerAvailability(record.breaker, now, cell === "send");
	}

	begin(endpointId: string, cell: RpcCellClass, probe: boolean): HealthToken {
		const now = this.options.clock.now();
		const record = this.refreshed(endpointId, now);
		this.cell(record, cell).requests++;
		if (probe) claimProbe(record.breaker, now + this.options.probeTtlMs);
		return { endpointId, cell, startedAtMs: now, probe };
	}

	report(token: HealthToken, outcome: HealthOutcome): void {
		this.emit(token, this.apply(token, outcome), outcome.kind === "slow");
	}

	private apply(token: HealthToken, outcome: HealthOutcome): RpcHealthTransition | undefined {
		const nowMs = this.options.clock.now();
		const record = this.refreshed(token.endpointId, nowMs);
		const cell = this.cell(record, token.cell);
		const timing = { nowMs, startedAtMs: token.startedAtMs, probe: token.probe };
		const halfLifeMs = this.options.halfLifeMs;
		const elapsedMs = nowMs - token.startedAtMs;
		switch (outcome.kind) {
			case "good":
				addOutcome(cell.counts, { nowMs, halfLifeMs, bad: 0 });
				return this.succeeded(record, cell, timing);
			case "neutral":
				return this.succeeded(record, cell, timing);
			case "transient":
				addOutcome(cell.counts, { nowMs, halfLifeMs, bad: TRANSIENT_WEIGHT });
				if (token.probe) releaseProbe(record.breaker, nowMs + PROBE_TRANSIENT_BACKOFF_MS);
				return undefined;
			case "rate-limit":
				return this.rateLimited(token, record, outcome.retryAfterMs);
			case "hard":
				if (outcome.censored) recordLatency(cell, elapsedMs, nowMs);
				return breakerHardFailure(record.breaker, this.options, timing);
			case "slow":
				recordLatency(cell, elapsedMs, nowMs);
				if (token.probe) releaseProbe(record.breaker, nowMs + PROBE_RECHECK_MS);
				return pauseCell(cell, nowMs, nowMs + SLOW_CELL_PAUSE_MS) ? "cell-limited" : undefined;
			case "none":
				if (token.probe) releaseProbe(record.breaker, nowMs + PROBE_RECHECK_MS);
				return undefined;
		}
	}

	/** A close after an outage forgets latency inflated by censored samples. */
	private succeeded(
		record: EndpointRecord,
		cell: HealthCell,
		timing: { nowMs: number; startedAtMs: number; probe: boolean },
	): RpcHealthTransition | undefined {
		recordLatency(cell, timing.nowMs - timing.startedAtMs, timing.nowMs);
		const transition = breakerSuccess(record.breaker, this.options, timing);
		if (transition === "breaker-closed")
			for (const item of record.cells.values()) resetLatency(item);
		return transition;
	}

	/** Briefly parks a slow or transiently erroring endpoint without counting a failure. */
	park(endpointId: string, durationMs: number): void {
		const breaker = this.record(endpointId).breaker;
		breaker.parkedUntilMs = Math.max(breaker.parkedUntilMs, this.options.clock.now() + durationMs);
	}

	score(endpointId: string, cell: RpcCellClass): number {
		const now = this.options.clock.now();
		const record = this.record(endpointId);
		const state = this.cell(record, cell);
		const endpointAvailability = availability(
			decay(record.breaker.counts, now, this.options.halfLifeMs),
		);
		const cellAvailability = availability(decay(state.counts, now, this.options.halfLifeMs));
		const peers = [...this.records.values()].map((item) => latencyOf(this.cell(item, cell), now));
		return endpointAvailability * cellAvailability * latencyFactor(latencyOf(state, now), peers);
	}

	/** Routing weight; equal for every endpoint when health routing is disabled. */
	weight(endpointId: string, cell: RpcCellClass): number {
		if (!this.options.enabled) return 1;
		const record = this.record(endpointId);
		const ramp = rampFactor(record.breaker, this.options, this.options.clock.now());
		return routingWeight(this.score(endpointId, cell), ramp);
	}

	consecutiveFailures(endpointId: string): number {
		return this.record(endpointId).breaker.consecutive;
	}

	breaker(endpointId: string): Readonly<EndpointBreaker> {
		return this.refreshed(endpointId, this.options.clock.now()).breaker;
	}

	cellHealth(endpointId: string, cell: RpcCellClass): RpcCellHealth {
		const now = this.options.clock.now();
		const state = this.cell(this.record(endpointId), cell);
		const counts = decay(state.counts, now, this.options.halfLifeMs);
		const total = counts.good + counts.bad;
		return {
			score: this.score(endpointId, cell),
			srttMs: state.srttMs,
			p95EstMs: p95Estimate(state),
			goodRate: total > 0 ? counts.good / total : 1,
			rateLimitHits: state.rateLimitHits,
			limitedUntilMs: state.limitedUntilMs > now ? state.limitedUntilMs : undefined,
			requests: state.requests,
		};
	}

	limitedUntil(endpointId: string, cell: RpcCellClass): number {
		return this.cell(this.record(endpointId), cell).limitedUntilMs;
	}

	rampFactor(endpointId: string): number {
		return rampFactor(this.record(endpointId).breaker, this.options, this.options.clock.now());
	}

	private rateLimited(
		token: HealthToken,
		record: EndpointRecord,
		retryAfterMs?: number,
	): RpcHealthTransition | undefined {
		const nowMs = this.options.clock.now();
		if (token.probe) releaseProbe(record.breaker, nowMs + PROBE_RECHECK_MS);
		const capMs = Math.min(
			this.options.maxCooldownMs,
			token.cell === "send" ? this.options.sendLimitCapMs : this.options.readLimitCapMs,
		);
		const started = recordRateLimit(this.cell(record, token.cell), {
			nowMs,
			startedAtMs: token.startedAtMs,
			retryAfterMs,
			capMs,
			halfLifeMs: this.options.halfLifeMs,
		});
		return started ? "cell-limited" : undefined;
	}

	private emit(
		token: HealthToken,
		transition: RpcHealthTransition | undefined,
		slow: boolean,
	): void {
		if (!transition) return;
		this.options.onEvent?.({
			endpointId: token.endpointId,
			transition,
			cell: transition === "cell-limited" ? token.cell : undefined,
			reason: slow ? "slow (read share expired)" : transitionReason(transition, token.probe),
			atMs: this.options.clock.now(),
		});
	}

	private refreshed(endpointId: string, nowMs: number): EndpointRecord {
		const record = this.record(endpointId);
		const transition = refreshBreaker(record.breaker, nowMs);
		if (transition)
			this.options.onEvent?.({
				endpointId,
				transition,
				reason: "open window elapsed",
				atMs: nowMs,
			});
		return record;
	}

	private record(endpointId: string): EndpointRecord {
		return this.records.get(endpointId) as EndpointRecord;
	}

	private cell(record: EndpointRecord, cell: RpcCellClass): HealthCell {
		return record.cells.get(cell) as HealthCell;
	}
}

function latencyOf(cell: HealthCell, nowMs: number): LatencySample {
	if (nowMs - cell.lastSampleAtMs > LATENCY_STALE_MS) return { p95Ms: undefined, samples: 0 };
	return { p95Ms: p95Estimate(cell), samples: cell.samples };
}

function transitionReason(transition: RpcHealthTransition, probe: boolean): string {
	if (transition === "breaker-open") return probe ? "half-open probe failed" : "hard failures";
	if (transition === "breaker-closed") return "half-open probes succeeded";
	if (transition === "cell-limited") return "rate limited";
	return "open window elapsed";
}
