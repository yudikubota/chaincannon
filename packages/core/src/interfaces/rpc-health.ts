/** Capability classes tracked per endpoint; docs/design/provider-health.md §2. */
export type RpcCellClass = "light" | "tx" | "block" | "heavy" | "send";

export type RpcBreakerState = "closed" | "open" | "half-open";

/** Tunables for the default executor's health model; all durations are monotonic milliseconds. */
export interface RpcHealthOptions {
	/** false keeps breakers and rate-limit pauses but routes with equal weights and sticky pins. */
	readonly enabled: boolean;
	readonly halfLifeMs: number;
	/** Two hard failures closer than this open the endpoint breaker. */
	readonly breakerWindowMs: number;
	/** First open duration before doubling; also capped by `cooldownMs`. */
	readonly openBaseMs: number;
	readonly rampMs: number;
	readonly halfOpenSuccesses: number;
	readonly readLimitCapMs: number;
	readonly sendLimitCapMs: number;
	/** Minimum time between soft re-pins of one wallet. */
	readonly repinIntervalMs: number;
}

export type RpcHealthTransition =
	| "breaker-open"
	| "breaker-half-open"
	| "breaker-closed"
	| "cell-limited"
	| "pin-moved";

/** Transition-only health notification; never emitted per request and never carries URLs. */
export interface RpcHealthEvent {
	readonly endpointId: string;
	readonly transition: RpcHealthTransition;
	readonly cell?: RpcCellClass;
	readonly reason: string;
	readonly atMs: number;
}

export interface RpcCellHealth {
	readonly score: number;
	readonly srttMs?: number;
	readonly p95EstMs?: number;
	readonly goodRate: number;
	readonly rateLimitHits: number;
	readonly limitedUntilMs?: number;
	readonly requests: number;
}
