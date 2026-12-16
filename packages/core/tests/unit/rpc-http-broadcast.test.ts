import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultBroadcastEngine } from "../../src/defaults/broadcast-engine.js";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { UnsafeNonceReleaseError } from "../../src/error-classes.js";
import { FakeClock } from "../support/fake-clock.js";
import {
	fixtureAttempt,
	fixtureControl,
	fixtureRef,
	fixtureWallet,
} from "../support/reliability-fixtures.js";

afterEach(() => vi.unstubAllGlobals());

async function setup(status: number) {
	const clock = new FakeClock();
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const request = JSON.parse(init.body as string);
			calls.push(request.method);
			const result =
				request.method === "eth_chainId"
					? "0x1"
					: request.method === "eth_getTransactionCount"
						? "0x0"
						: null;
			const body =
				request.method === "eth_sendRawTransaction"
					? {
							jsonrpc: "2.0",
							id: request.id,
							error: { code: -32000, message: "insufficient funds" },
						}
					: { jsonrpc: "2.0", id: request.id, result };
			return {
				status: request.method === "eth_sendRawTransaction" ? status : 200,
				headers: new Headers(),
				body: null,
				json: async () => body,
			};
		}),
	);
	const rpc = new DefaultRpcExecutor({
		clock,
		endpoints: [{ endpointId: "only", url: "https://only.example/SECRET" }],
		requestTimeoutMs: 1_000,
		cooldownMs: 30_000,
		maxCooldownMs: 300_000,
		readMaxAttempts: 1,
	});
	const ledger = new InMemoryNonceLedger({ clock, rpc, startupPollIntervalMs: 1_000 });
	await ledger.initialize({
		wallet: fixtureWallet(),
		startupPending: "wait",
		control: fixtureControl(),
	});
	const reservation = await ledger.reserve({
		wallet: fixtureWallet(),
		operationId: "op-1",
		control: fixtureControl(),
	});
	const attempt = fixtureAttempt();
	const engine = new DefaultBroadcastEngine({
		clock,
		rpc,
		retry: { maxInvocations: 1, timeoutMs: 30_000, initialBackoffMs: 0, maxBackoffMs: 0 },
	});
	const result = await engine.broadcast({
		ref: fixtureRef(),
		attempt,
		family: [attempt],
		exposures: [],
		control: fixtureControl(),
		beforeInvoke: (invocation) => ledger.commit({ reservation, invocation }),
		onEvidence: (evidence) => ledger.recordBroadcastResult({ reservation, evidence }),
	});
	return { calls, ledger, reservation, result, rpc };
}

describe("HTTP status and broadcast exposure", () => {
	it("probes an HTTP 500 rejection and keeps its nonce reserved", async () => {
		const { calls, ledger, reservation, result, rpc } = await setup(500);
		expect(result).toMatchObject({ outcome: "unknown", evidence: [{ kind: "unknown" }] });
		expect(calls).toContain("eth_getTransactionReceipt");
		expect(calls).toContain("eth_getTransactionByHash");
		await expect(
			ledger.releaseUnbroadcast({ reservation, reason: "definitively-rejected" }),
		).rejects.toBeInstanceOf(UnsafeNonceReleaseError);
		const next = await ledger.reserve({
			wallet: fixtureWallet(),
			operationId: "op-2",
			control: fixtureControl(),
		});
		expect(next.nonce).toBe(1);
		expect(rpc.health()[0]).toMatchObject({ state: "eligible", failures: 0 });
	});

	it("releases a nonce after the same rejection on HTTP 200", async () => {
		const { calls, ledger, reservation, result } = await setup(200);
		expect(result).toMatchObject({
			outcome: "definitively-rejected",
			rejection: { code: "insufficient-funds" },
		});
		expect(calls).not.toContain("eth_getTransactionReceipt");
		await ledger.releaseUnbroadcast({ reservation, reason: "definitively-rejected" });
		const next = await ledger.reserve({
			wallet: fixtureWallet(),
			operationId: "op-2",
			control: fixtureControl(),
		});
		expect(next.nonce).toBe(0);
	});
});
