export interface SleepInput {
	readonly durationMs: number;
	readonly signal: AbortSignal;
}

/** now() is monotonic; epochMs() is metadata only. docs/design/reliability.md §§1, 6. */
export interface Clock {
	now(): number;
	epochMs(): number;
	sleep(input: SleepInput): Promise<void>;
}
