import type { FailureCategory, SanitizedCause } from "./lifecycle-types.js";

export type ReliabilityErrorCategory =
	| FailureCategory
	| "unknown"
	| "reverted"
	| "nonce"
	| "capacity"
	| "preparation"
	| "state"
	| "rpc"
	| "cleanup";

/** Stored failure data is sanitized; caller-only submission errors may retain the original cause. */
export abstract class ReliabilityError extends Error {
	readonly cause?: unknown;

	protected constructor(
		name: string,
		readonly code: string,
		readonly category: ReliabilityErrorCategory,
		message: string,
		cause?: SanitizedCause,
		originalCause?: unknown,
	) {
		super(message);
		this.name = name;
		this.cause =
			originalCause === undefined
				? cause && { name: cause.name, message: cause.message, code: cause.code }
				: originalCause;
	}
}
