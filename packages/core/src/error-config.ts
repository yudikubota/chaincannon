import { ReliabilityError } from "./error-base.js";

export interface ConfigurationFailure {
	readonly field: string;
	readonly reason: "missing" | "invalid" | "unsupported" | "duplicate";
	/** Static guidance; never contains a raw URL or credential. */
	readonly hint?: string;
}

export class ConfigurationError extends ReliabilityError {
	constructor(readonly details: ConfigurationFailure) {
		super(
			"ConfigurationError",
			"CONFIGURATION_INVALID",
			"validation",
			`Configuration is invalid${details.hint ? `: ${details.hint}` : ""}`,
		);
	}
}
