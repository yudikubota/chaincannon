// JSON-RPC error codes used by major providers to signal rate limiting.
// Alchemy: -32005, Polygon RPC: -32016, Infura: -32097 (daily quota).
const RATE_LIMIT_RPC_CODES = new Set([-32005, -32016, -32097]);

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
	if (!headerValue) return undefined;
	const seconds = Number(headerValue);
	if (Number.isFinite(seconds) && seconds >= 0) {
		// Per HTTP spec Retry-After is in seconds. Clamp to a sane upper bound.
		return Math.min(Math.round(seconds * 1000), 5 * 60_000);
	}
	const asDate = Date.parse(headerValue);
	if (!Number.isNaN(asDate)) {
		return Math.max(0, Math.min(asDate - Date.now(), 5 * 60_000));
	}
	return undefined;
}

export function isRateLimitRpcError(code: number, message: string): boolean {
	if (RATE_LIMIT_RPC_CODES.has(code)) return true;
	const lower = message.toLowerCase();
	return (
		lower.includes("rate limit") ||
		lower.includes("too many requests") ||
		lower.includes("quota exceeded")
	);
}

export function redactRpcMessage(message: string): string {
	return message.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
		try {
			const url = new URL(value);
			return `${url.protocol}//${url.host}`;
		} catch {
			return "rpc";
		}
	});
}

export function isRpcEnvelope(
	value: unknown,
	id: number,
): value is {
	readonly result?: unknown;
	readonly error?: { code: number; message: string };
} {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const envelope = value as Record<string, unknown>;
	if (envelope.jsonrpc !== "2.0" || envelope.id !== id) return false;
	const hasResult = Object.hasOwn(envelope, "result");
	const hasError = Object.hasOwn(envelope, "error");
	if (hasResult === hasError) return false;
	if (!hasError) return true;
	const error = envelope.error;
	if (!error || typeof error !== "object" || Array.isArray(error)) return false;
	const fields = error as Record<string, unknown>;
	return typeof fields.code === "number" && typeof fields.message === "string";
}
