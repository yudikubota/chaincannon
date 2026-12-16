export class FakeContractError extends Error {
	readonly code = "FAKE_UNCONFIGURED";
	constructor(readonly method: string) {
		super(`Fake method ${method} has no configured response`);
		this.name = "FakeContractError";
	}
}

export class FakeScriptExhaustedError extends Error {
	readonly code = "FAKE_SCRIPT_EXHAUSTED";
	constructor(readonly method: string) {
		super(`No scripted response remains for ${method}`);
		this.name = "FakeScriptExhaustedError";
	}
}

export class FakeSleepAbortedError extends Error {
	readonly code = "FAKE_SLEEP_ABORTED";
	constructor() {
		super("Fake clock sleep was aborted");
		this.name = "FakeSleepAbortedError";
	}
}

export class FakeInvalidAdvanceError extends RangeError {
	readonly code = "FAKE_INVALID_ADVANCE";
	constructor(readonly durationMs: number) {
		super("Fake clock advance must be finite and nonnegative");
		this.name = "FakeInvalidAdvanceError";
	}
}
