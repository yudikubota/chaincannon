import { describe, expect, it, vi } from "vitest";
import type { FinalReceiptEvent } from "../../src/index.js";
import {
	createEoaSigner,
	SubmissionFailedError,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "../../src/index.js";
import { smokeMain } from "../manual/smoke.js";
import { parseSmokeConfig, SmokeConfigurationError } from "../manual/smoke-config.js";
import type { SmokeRun } from "../manual/smoke-run.js";
import { runSmoke } from "../manual/smoke-run.js";
import { fixtureRef } from "../support/reliability-fixtures.js";

const env = {
	CHAINCANNON_RPC_URLS: "https://user:SECRET@rpc.invalid/private/API_KEY, http://localhost:1234",
	CHAINCANNON_PRIVATE_KEYS: `0x${"1".repeat(64)},0x${"2".repeat(64)}`,
	CHAINCANNON_CHAIN_ID: "8453",
};
const ref = fixtureRef();
const final: FinalReceiptEvent = {
	operationId: ref.operationId,
	revision: 1,
	ref,
	hash: ref.hashes[0],
	late: false,
	latency: null,
	finality: {
		endpointId: "endpoint-1",
		endpointLabel: "rpc",
		observedAtEpochMs: 1,
		blockTimestampSeconds: 1,
		canonicalBlockHash: "0x1234",
		confirmations: 1,
		observedHead: { number: 1, hash: "0x1234", timestampSeconds: 1, gasLimit: 30_000_000n },
		receipt: {
			transactionHash: ref.hashes[0],
			blockNumber: 1,
			blockHash: "0x1234",
			status: 1,
			gasUsed: 21_000n,
			effectiveGasPrice: 1n,
		},
	},
};

function fixture() {
	const wallets = env.CHAINCANNON_PRIVATE_KEYS.split(",").map(createEoaSigner);
	const send = vi.fn<SmokeRun["session"]["send"]>().mockResolvedValue(ref);
	const waitForConfirmation = vi
		.fn<SmokeRun["session"]["waitForConfirmation"]>()
		.mockResolvedValue(final);
	const close = vi
		.fn<SmokeRun["session"]["close"]>()
		.mockResolvedValue({ complete: true, unresolved: [], cleanupErrors: [] });
	const before = wallets.map((wallet) => ({ wallet: wallet.address, latest: 5, pending: 5 }));
	const after = wallets.map((wallet) => ({ wallet: wallet.address, latest: 7, pending: 7 }));
	const readNonces = vi
		.fn<SmokeRun["readNonces"]>()
		.mockResolvedValueOnce(before)
		.mockResolvedValueOnce(after);
	const input: SmokeRun = {
		session: { send, waitForConfirmation, close },
		wallets,
		txCount: 4,
		endpointIds: ["endpoint-1", "endpoint-2"],
		now: () => 0,
		checkNetwork: vi.fn(async () => {}),
		readNonces,
	};
	return { input, send, waitForConfirmation, close, before, after };
}

describe("opt-in smoke configuration", () => {
	it("parses lists and uses twenty transactions by default", () => {
		const config = parseSmokeConfig(env);
		expect(config).toMatchObject({ chainId: 8453, txCount: 20 });
		expect(config.rpcUrls).toHaveLength(2);
		expect(config.privateKeys).toHaveLength(2);
	});
	it.each([
		{ CHAINCANNON_CHAIN_ID: "0" },
		{ CHAINCANNON_CHAIN_ID: "1.5" },
		{ CHAINCANNON_CHAIN_ID: "9007199254740992" },
		{ CHAINCANNON_TX_COUNT: "0" },
		{ CHAINCANNON_TX_COUNT: "-1" },
		{ CHAINCANNON_TX_COUNT: "NaN" },
		{ CHAINCANNON_RPC_URLS: "https://rpc.invalid," },
		{ CHAINCANNON_RPC_URLS: "file:///secret" },
		{ CHAINCANNON_PRIVATE_KEYS: "" },
		{ CHAINCANNON_CHAIN_ID: "1" },
		{ CHAINCANNON_CHAIN_ID: "1", CHAINCANNON_ALLOW_MAINNET: "true" },
	])("rejects invalid or unapproved inputs: %j", (overrides) => {
		expect(() => parseSmokeConfig({ ...env, ...overrides })).toThrow(SmokeConfigurationError);
	});
	it("requires explicit CHAINCANNON_ALLOW_MAINNET=1 for chain one", () => {
		expect(
			parseSmokeConfig({ ...env, CHAINCANNON_CHAIN_ID: "1", CHAINCANNON_ALLOW_MAINNET: "1" })
				.chainId,
		).toBe(1);
	});
	it("uses only the approved CHAINCANNON_ environment keys", () => {
		expect(parseSmokeConfig({ ...env, CHAINCANNON_TX_COUNT: "3", TX_COUNT: "99" }).txCount).toBe(3);
		expect(() =>
			parseSmokeConfig({
				CHAINCANNON_RPC_URLS: env.CHAINCANNON_RPC_URLS,
				PRIVATE_KEYS: env.CHAINCANNON_PRIVATE_KEYS,
				CHAIN_ID: "8453",
			}),
		).toThrow(SmokeConfigurationError);
		expect(() =>
			parseSmokeConfig({ ...env, CHAINCANNON_CHAIN_ID: "1", ALLOW_MAINNET: "1" }),
		).toThrow(SmokeConfigurationError);
	});
	it("imports safely and reports malformed secrets without issuing network requests", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		const lines: string[] = [];
		try {
			expect(
				await smokeMain({ ...env, CHAINCANNON_PRIVATE_KEYS: "PRIVATE_KEY_SECRET" }, (line) => {
					lines.push(line);
				}),
			).toBe(1);
			expect(fetch).not.toHaveBeenCalled();
			expect(lines.join()).not.toMatch(/PRIVATE_KEY_SECRET|SECRET|API_KEY|https?:/);
			expect(JSON.parse(lines[0])).toMatchObject({ code: "SMOKE_CONFIGURATION_INVALID", sent: 0 });
		} finally {
			fetch.mockRestore();
		}
	});
});

describe("smoke execution with mocked network", () => {
	it("sends zero-value self-transfers round robin and reports confirmation percentiles and nonces", async () => {
		const f = fixture();
		let now = 0;
		let index = 0;
		f.waitForConfirmation.mockImplementation(async () => {
			now += ++index * 10;
			return final;
		});
		const summary = await runSmoke({ ...f.input, now: () => now });
		expect(summary).toMatchObject({
			attempted: 4,
			sent: 4,
			confirmed: 4,
			unknown: 0,
			failed: 0,
			p50LatencyMs: 20,
			p95LatencyMs: 40,
			noncesBefore: f.before,
			noncesAfter: f.after,
		});
		for (const [index, call] of f.send.mock.calls.entries()) {
			const address = f.input.wallets[index % 2].address;
			expect(call).toEqual([{ to: address, value: 0n, gas: 21_000n }, { wallet: address }]);
		}
		expect(f.close).toHaveBeenCalledExactlyOnceWith({ mode: "cancel", timeoutMs: 5_000 });
	});
	it("counts definite failures, ambiguous sends and mined reverts without exposing their causes", async () => {
		const f = fixture();
		f.send.mockRejectedValueOnce(
			new SubmissionFailedError({
				operationId: "failed",
				outcome: "not-submitted",
				stage: "admission",
				category: "capacity",
				message: "PRIVATE_KEY_SECRET",
			}),
		);
		f.send.mockRejectedValueOnce(
			new SubmissionUnknownError({
				outcome: "unknown",
				ref,
				reason: "broadcast-budget",
				cause: { name: "ProviderError", message: env.CHAINCANNON_RPC_URLS },
			}),
		);
		f.waitForConfirmation.mockRejectedValueOnce(
			new TransactionRevertedError({ ref, finality: final.finality }),
		);
		const summary = await runSmoke(f.input);
		expect(summary).toMatchObject({ attempted: 4, sent: 2, confirmed: 1, unknown: 1, failed: 2 });
		expect(JSON.stringify(summary)).not.toMatch(/SECRET|API_KEY|https?:/);
		expect(f.close).toHaveBeenCalledOnce();
	});
	it("closes without submitting when network preflight fails", async () => {
		const f = fixture();
		const summary = await runSmoke({
			...f.input,
			checkNetwork: async () => {
				throw new SmokeConfigurationError("CHAINCANNON_CHAIN_ID");
			},
		});
		expect(summary).toMatchObject({ code: "SMOKE_PREFLIGHT_FAILED", attempted: 0 });
		expect(f.send).not.toHaveBeenCalled();
		expect(f.close).toHaveBeenCalledOnce();
	});
	it("contains raw close failures and emits only a static code", async () => {
		const f = fixture();
		f.close.mockRejectedValueOnce(new SmokeConfigurationError(env.CHAINCANNON_RPC_URLS));
		const summary = await runSmoke(f.input);
		expect(summary.code).toBe("SMOKE_CLOSE_FAILED");
		expect(JSON.stringify(summary)).not.toMatch(/SECRET|API_KEY|https?:/);
	});
	it("fails an incomplete close even without unresolved records or cleanup errors", async () => {
		const f = fixture();
		f.close.mockResolvedValueOnce({ complete: false, unresolved: [], cleanupErrors: [] });
		expect(await runSmoke(f.input)).toMatchObject({
			code: "SMOKE_CLOSE_FAILED",
			unresolvedAtClose: 0,
		});
	});
});
