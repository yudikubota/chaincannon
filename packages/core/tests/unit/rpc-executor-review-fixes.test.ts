import { describe, expect, it } from "vitest";
import { RpcResponseError } from "../../src/defaults/json-rpc-errors.js";
import type { RpcEndpointState } from "../../src/defaults/rpc-executor-health.js";
import { handleReadFailure, isTransientReadFailure } from "../../src/defaults/rpc-executor-read.js";
import { FakeClock } from "../support/fake-clock.js";
import { createHealthBook } from "../support/health-fixtures.js";

function setup() {
	const clock = new FakeClock();
	clock.advance(1_000);
	const { book } = createHealthBook(clock, ["e"]);
	const endpoint = {
		config: { endpointId: "e", url: "https://e.example" },
		label: "e",
		quarantined: false,
		unsupportedMethods: new Set<string>(),
	} as unknown as RpcEndpointState;
	const context = () => ({
		book,
		token: book.begin("e", "light", false),
		shareExpired: false,
		cancelled: false,
	});
	return { clock, book, endpoint, context };
}

describe("handleReadFailure -32603 classification", () => {
	it.each([
		["revert", "execution reverted: nope"],
		["insufficient funds", "insufficient funds for transfer"],
	])("treats a -32603 %s as terminal, not transient", (_name, message) => {
		const { endpoint, context } = setup();
		const error = new RpcResponseError(-32603, message, 200);
		let thrown: unknown;
		try {
			handleReadFailure(endpoint, "eth_estimateGas", error, context());
		} catch (caught) {
			thrown = caught;
		}
		expect(thrown).toBeDefined();
		expect(isTransientReadFailure(thrown)).toBe(false);
	});

	it("still retries a plain -32603 internal error", () => {
		const { endpoint, context, book } = setup();
		const error = new RpcResponseError(-32603, "internal error", 200);
		const failure = handleReadFailure(endpoint, "eth_gasPrice", error, context());
		expect(isTransientReadFailure(failure)).toBe(true);
		// A transient answer lowers the cell score but is not an endpoint failure.
		expect(book.consecutiveFailures("e")).toBe(0);
		expect(book.cellHealth("e", "light").goodRate).toBe(0);
	});
});

describe("HealthBook cooldown bursts", () => {
	it("keeps a rate limit in its cell without counting an endpoint failure", () => {
		const { book } = setup();
		book.report(book.begin("e", "light", false), { kind: "rate-limit" });
		expect(book.consecutiveFailures("e")).toBe(0);
		expect(book.availability("e", "light").ok).toBe(false);
		expect(book.availability("e", "tx").ok).toBe(true);
		expect(book.availability("e", "send").ok).toBe(true);
	});

	it("never shortens an open breaker", () => {
		const { clock, book } = setup();
		const early = book.begin("e", "light", false);
		book.report(book.begin("e", "light", false), { kind: "hard", censored: false });
		book.report(book.begin("e", "light", false), { kind: "hard", censored: false });
		const openUntil = book.breaker("e").openUntilMs;
		clock.advance(10);
		book.report(book.begin("e", "light", false), { kind: "rate-limit" });
		book.report(early, { kind: "hard", censored: false });
		expect(book.breaker("e")).toMatchObject({
			state: "open",
			openUntilMs: openUntil,
			openCount: 1,
		});
	});
});
