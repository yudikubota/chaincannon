import { HealthBook, type HealthBookOptions } from "../../src/defaults/rpc-health-book.js";
import { DEFAULT_RPC_HEALTH } from "../../src/defaults-constants.js";
import type { RpcHealthEvent } from "../../src/interfaces/rpc-health.js";
import type { FakeClock } from "./fake-clock.js";

/** A HealthBook on a fake clock with production defaults and recorded transition events. */
export function createHealthBook(
	clock: FakeClock,
	endpointIds: readonly string[],
	overrides: Partial<HealthBookOptions> = {},
): { book: HealthBook; events: RpcHealthEvent[] } {
	const events: RpcHealthEvent[] = [];
	const book = new HealthBook(endpointIds, {
		...DEFAULT_RPC_HEALTH,
		clock,
		cooldownMs: 30_000,
		maxCooldownMs: 300_000,
		probeTtlMs: 16_000,
		onEvent: (event) => events.push(event),
		...overrides,
	});
	return { book, events };
}
