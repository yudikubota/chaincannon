import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import type { BroadcastEvidence } from "../../src/rpc-types.js";
import {
	BROADCAST_SHAPES,
	SHAPE_ADDRESS,
	type ShapeResponder,
	shapeAttempt,
	shapeReply,
} from "../support/broadcast-shapes.js";
import { FakeClock } from "../support/fake-clock.js";

/** Evidence captured from the pre-health executor (commit 31817d8) for every shape and attemptIndex 0/1. */
const GOLDEN: Record<string, unknown> = JSON.parse(
	readFileSync(new URL("../support/broadcast-evidence.golden.json", import.meta.url), "utf8"),
);
const ATTEMPTS = [0, 1] as const;
const CASES = BROADCAST_SHAPES.flatMap(([name, responder]) =>
	ATTEMPTS.map((attemptIndex) => [`${name}#${attemptIndex}`, responder, attemptIndex] as const),
);

/** Same serialization as the capture script: plain JSON, bigint as "<n>n". */
function plain(evidence: BroadcastEvidence): unknown {
	return JSON.parse(
		JSON.stringify(evidence, (_key, value) =>
			typeof value === "bigint" ? `${value}n` : (value as unknown),
		),
	);
}

/** Drops the fields that name where and when the invocation ran, keeping what it means. */
function meaning(value: unknown): unknown {
	const { invocationId, invokedAtMs, endpointId, endpointLabel, ...rest } = value as Record<
		string,
		unknown
	>;
	return rest;
}

interface Harness {
	readonly clock: FakeClock;
	readonly executor: DefaultRpcExecutor;
	/** Sends fail with a connection reset while > 0; each failure decrements it. */
	failSends: number;
	/** When set, the shape's send waits for this promise before answering. */
	hold?: Promise<void>;
	sendStarted: () => void;
}

function harness(
	responder: ShapeResponder,
	ids: readonly string[],
	health = { enabled: true },
): Harness {
	const clock = new FakeClock();
	const state: Harness = {
		clock,
		failSends: 0,
		sendStarted: () => {},
		executor: new DefaultRpcExecutor({
			clock,
			endpoints: ids.map((id) => ({ endpointId: id, url: `https://${id}.example/SECRET` })),
			requestTimeoutMs: 1_000,
			cooldownMs: 30_000,
			maxCooldownMs: 300_000,
			readMaxAttempts: 1,
			health,
		}),
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			if (body.method === "eth_chainId")
				return shapeReply(200, { jsonrpc: "2.0", id: body.id, result: "0x1" });
			if (body.method === "eth_gasPrice" || url.includes("://down.")) throw new TypeError("x");
			if (state.failSends > 0) {
				state.failSends--;
				throw new TypeError("fetch failed");
			}
			state.sendStarted();
			if (state.hold) await state.hold;
			return responder(body.id);
		}),
	);
	return state;
}

function send(
	state: Harness,
	attemptIndex: number,
	excludeEndpointIds?: string[],
): Promise<BroadcastEvidence> {
	return state.executor.send({
		attempt: shapeAttempt(attemptIndex),
		routing: { chainId: 1, wallet: SHAPE_ADDRESS, excludeEndpointIds },
		control: { signal: new AbortController().signal, deadlineMs: state.clock.now() + 10_000 },
		beforeInvoke: async () => {},
	});
}

async function failRead(state: Harness, excludeEndpointIds?: string[]): Promise<void> {
	await expect(
		state.executor.read({
			method: "eth_gasPrice",
			params: [] as never,
			routing: { chainId: 1, excludeEndpointIds },
			control: { signal: new AbortController().signal, deadlineMs: state.clock.now() + 10_000 },
		}),
	).rejects.toBeDefined();
}

async function settle(): Promise<void> {
	for (let index = 0; index < 200; index++) await Promise.resolve();
}

describe("health routing never changes broadcast evidence", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("has a golden entry for every shape and attempt index", () => {
		expect(Object.keys(GOLDEN).sort()).toEqual(CASES.map(([key]) => key).sort());
	});

	it.each(CASES)("%s matches the pre-health golden exactly", async (key, responder, index) => {
		for (const enabled of [true, false]) {
			const state = harness(responder, ["only"], { enabled });
			expect(plain(await send(state, index))).toEqual(GOLDEN[key]);
		}
	});

	it.each(CASES)("%s keeps its meaning beside an open breaker", async (key, responder, index) => {
		const state = harness(responder, ["down", "up"]);
		await failRead(state, ["up"]);
		await failRead(state, ["up"]);
		const down = state.executor.health().find((item) => item.endpointId === "down");
		expect(down?.breaker).toBe("open");
		const evidence = await send(state, index);
		expect(evidence.endpointId).toBe("up");
		expect(meaning(plain(evidence))).toEqual(meaning(GOLDEN[key]));
	});

	it.each(CASES)(
		"%s keeps its meaning on a re-qualified half-open endpoint",
		async (key, responder, index) => {
			const state = harness(responder, ["only"]);
			state.failSends = 2;
			await send(state, 0);
			await send(state, 0);
			expect(state.executor.health()[0]?.breaker).toBe("open");
			state.clock.advance(2_000);
			const evidence = await send(state, index);
			expect(meaning(plain(evidence))).toEqual(meaning(GOLDEN[key]));
		},
	);

	it.each(CASES)(
		"%s matches the golden when the breaker opens mid-flight",
		async (key, responder, index) => {
			const state = harness(responder, ["only"]);
			let release: () => void = () => {};
			state.hold = new Promise((resolve) => {
				release = resolve;
			});
			const started = new Promise<void>((resolve) => {
				state.sendStarted = resolve;
			});
			const pending = send(state, index);
			await started;
			await failRead(state);
			await failRead(state);
			expect(state.executor.health()[0]?.breaker).toBe("open");
			release();
			expect(plain(await pending)).toEqual(GOLDEN[key]);
		},
	);

	it.each(CASES)(
		"%s keeps its meaning when the breaker reaches half-open mid-flight",
		async (key, responder, index) => {
			const state = harness(responder, ["only"]);
			let release: () => void = () => {};
			state.hold = new Promise((resolve) => {
				release = resolve;
			});
			const started = new Promise<void>((resolve) => {
				state.sendStarted = resolve;
			});
			const pending = send(state, index);
			await started;
			await failRead(state);
			await failRead(state);
			state.clock.advance(2_000);
			await settle();
			expect(state.executor.health()[0]?.breaker).toBe("half-open");
			release();
			expect(meaning(plain(await pending))).toEqual(meaning(GOLDEN[key]));
		},
	);
});
