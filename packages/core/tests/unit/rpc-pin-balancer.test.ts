import { describe, expect, it } from "vitest";
import {
	PinBalancer,
	type PinCandidate,
	type PinMove,
} from "../../src/defaults/rpc-pin-balancer.js";
import { FakeClock } from "../support/fake-clock.js";

function setup(enabled = true) {
	const clock = new FakeClock();
	const moves: PinMove[] = [];
	const balancer = new PinBalancer({
		clock,
		enabled,
		repinIntervalMs: 10_000,
		onMove: (move) => moves.push(move),
	});
	return { clock, balancer, moves };
}

const candidate = (id: string, score = 1, weight = score * score): PinCandidate => ({
	id,
	score,
	weight,
});

function send(
	balancer: PinBalancer,
	wallet: string,
	candidates: readonly PinCandidate[],
	sendable: (id: string) => boolean = () => true,
): string {
	const endpointId = balancer.choose({ wallet, candidates, sendable });
	balancer.recordSend(endpointId, wallet);
	return endpointId;
}

describe("PinBalancer", () => {
	it("spreads first pins evenly instead of following a cursor", () => {
		const { balancer } = setup();
		const pool = [candidate("a"), candidate("b"), candidate("c")];
		const pins = Array.from({ length: 10 }, (_, index) => send(balancer, `w${index}`, pool));
		expect(pins.filter((id) => id === "a")).toHaveLength(4);
		expect(pins.filter((id) => id === "b")).toHaveLength(3);
		expect(pins.filter((id) => id === "c")).toHaveLength(3);
	});

	it("prefers endpoints with more send weight for first pins", () => {
		const { balancer } = setup();
		const pool = [candidate("slow", 0.5), candidate("fast", 1)];
		const pins = Array.from({ length: 10 }, (_, index) => send(balancer, `w${index}`, pool));
		expect(pins.filter((id) => id === "fast").length).toBeGreaterThanOrEqual(7);
	});

	it("does not re-pin within 10 s when the keep rule fails, then moves", () => {
		const { clock, balancer, moves } = setup();
		expect(send(balancer, "w", [candidate("a"), candidate("b")])).toBe("a");
		clock.advance(5_000);
		expect(send(balancer, "w", [candidate("a"), candidate("b")])).toBe("a");
		const degraded = [candidate("a", 0.4), candidate("b", 1)];
		expect(send(balancer, "w", degraded)).toBe("a");
		clock.advance(5_000);
		expect(send(balancer, "w", degraded)).toBe("b");
		expect(send(balancer, "w", [candidate("a"), candidate("b", 0.4)])).toBe("b");
		expect(moves).toEqual([{ wallet: "w", from: "a", to: "b", reason: "keep-rule" }]);
	});

	it("spreads a burst of forced moves instead of herding onto one endpoint", () => {
		const { balancer, moves } = setup();
		const pool = [candidate("a"), candidate("b"), candidate("c"), candidate("d")];
		for (let index = 0; index < 8; index++) send(balancer, `w${index}`, pool);
		// d carries the least recent traffic, so a send-count-first choice would herd onto it.
		for (let extra = 0; extra < 3; extra++)
			for (const wallet of ["w1", "w2"]) send(balancer, wallet, pool);
		const survivors = pool.slice(1);
		// Moves land before the moved wallets' sends are recorded, as with concurrent sends.
		for (let index = 0; index < 8; index++)
			balancer.choose({ wallet: `w${index}`, candidates: survivors, sendable: (id) => id !== "a" });
		const targets = moves.map((move) => move.to);
		expect(targets).toHaveLength(2);
		expect(new Set(targets).size).toBe(2);
		for (const id of ["b", "c", "d"]) expect(balancer.pinnedWallets(id)).toBeLessThanOrEqual(3);
	});

	it("forces a re-pin immediately when the pinned endpoint cannot send", () => {
		const { balancer, moves } = setup();
		const pool = [candidate("a"), candidate("b")];
		expect(send(balancer, "w", pool)).toBe("a");
		expect(send(balancer, "w", [candidate("b")], (id) => id !== "a")).toBe("b");
		expect(send(balancer, "w", pool)).toBe("b");
		expect(moves).toEqual([{ wallet: "w", from: "a", to: "b", reason: "unavailable" }]);
	});

	it("routes one invocation around an excluded pin without moving it", () => {
		const { balancer, moves } = setup();
		expect(send(balancer, "w", [candidate("a"), candidate("b")])).toBe("a");
		expect(send(balancer, "w", [candidate("b")])).toBe("b");
		expect(balancer.pinnedEndpoint("w")).toBe("a");
		expect(moves).toEqual([]);
	});

	it("keeps pins sticky when health routing is disabled unless the endpoint is unusable", () => {
		const { clock, balancer } = setup(false);
		expect(send(balancer, "w", [candidate("a"), candidate("b")])).toBe("a");
		clock.advance(60_000);
		expect(send(balancer, "w", [candidate("a", 0.1), candidate("b")])).toBe("a");
		expect(send(balancer, "w", [candidate("b")], (id) => id === "b")).toBe("b");
	});

	it("rebalances an overloaded endpoint by moving only its least-recently-sending wallet", () => {
		const { clock, balancer, moves } = setup();
		const pool = [candidate("a"), candidate("b"), candidate("c")];
		// Three wallets end up on "a" because the others were unavailable when they first sent.
		for (const wallet of ["busy", "idle", "other"])
			send(balancer, wallet, [candidate("a")], (id) => id === "a");
		clock.advance(1);
		send(balancer, "idle", [candidate("a")], (id) => id === "a");
		for (let tick = 0; tick < 30; tick++) {
			clock.advance(500);
			send(balancer, "busy", pool);
			send(balancer, "other", pool);
		}
		expect(moves.map((move) => move.wallet)).not.toContain("busy");
		expect(moves.map((move) => move.wallet)).not.toContain("other");
		clock.advance(500);
		expect(send(balancer, "idle", pool)).not.toBe("a");
		expect(moves).toEqual([
			expect.objectContaining({ wallet: "idle", from: "a", reason: "rebalance" }),
		]);
	});
});
