import { describe, expect, it, vi } from "vitest";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import {
	DeadlineExceededError,
	OperationCancelledError,
	RpcRequestError,
	UnreconciledWalletError,
} from "../../src/error-classes.js";
import { WalletNotInitializedError } from "../../src/error-state.js";
import type { StartupPending } from "../../src/lifecycle-types.js";
import type { InitializeWallet } from "../../src/nonce-ledger-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureWallet, TEST_ADDRESS } from "../support/reliability-fixtures.js";

function setup() {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	const ledger = new InMemoryNonceLedger({ clock, rpc, startupPollIntervalMs: 1_000 });
	return { clock, rpc, ledger };
}

/** Each pair answers one latest + one pending read, independent of call order. */
function scriptCounts(rpc: FakeRpcExecutor, latest: number, pending: number, pairs = 1): void {
	for (let i = 0; i < pairs * 2; i++) {
		rpc.enqueueReadStep("eth_getTransactionCount", async (input) => ({
			value: input.params[1] === "latest" ? latest : pending,
			endpointId: "fake-rpc",
			endpointLabel: "https://fake-rpc.invalid",
			observedAtMs: 0,
		}));
	}
}

/** Like a deadline-enforcing executor: reads at or after the control deadline reject. */
function scriptDeadlineCounts(
	rpc: FakeRpcExecutor,
	clock: FakeClock,
	counts: { latest: number; pending: number; pairs: number },
): void {
	for (let i = 0; i < counts.pairs * 2; i++) {
		rpc.enqueueReadStep("eth_getTransactionCount", async (input) => {
			if (clock.now() >= input.control.deadlineMs) {
				throw new DeadlineExceededError({ stage: "read", deadlineMs: input.control.deadlineMs });
			}
			return {
				value: input.params[1] === "latest" ? counts.latest : counts.pending,
				endpointId: "fake-rpc",
				endpointLabel: "https://fake-rpc.invalid",
				observedAtMs: clock.now(),
			};
		});
	}
}

function initInput(
	startupPending: StartupPending = "wait",
	control = fixtureControl({ deadlineMs: 120_000 }),
): InitializeWallet {
	return { wallet: fixtureWallet(), startupPending, control };
}

async function advanceSleep(clock: FakeClock, durationMs: number): Promise<void> {
	await vi.waitFor(() => expect(clock.pendingSleeps()).toBe(1));
	clock.advance(durationMs);
}

const readFailure = () =>
	new RpcRequestError({
		kind: "timeout",
		method: "eth_getTransactionCount",
		endpointId: "fake-rpc",
		endpointLabel: "https://fake-rpc.invalid",
		possibleExposure: false,
	});

describe("InMemoryNonceLedger initialize", () => {
	it("shares one promise across concurrent callers, including mixed-case addresses", async () => {
		const { rpc, ledger } = setup();
		scriptCounts(rpc, 3, 3);
		const first = ledger.initialize(initInput());
		const mixedCase = fixtureWallet({ address: `0x${TEST_ADDRESS.slice(2).toUpperCase()}` });
		const second = ledger.initialize({ ...initInput(), wallet: mixedCase });

		expect(second).toBe(first);
		const snapshot = await first;
		expect(rpc.reads).toHaveLength(2);
		expect(snapshot).toMatchObject({ initialized: true, latest: 3, pending: 3, nextNonce: 3 });
		expect(snapshot.key).toBe(`nonce:1:${TEST_ADDRESS.toLowerCase()}`);
		await expect(ledger.initialize(initInput())).resolves.toMatchObject({ nextNonce: 3 });
		expect(rpc.reads).toHaveLength(2);
	});

	it("keys wallets per chain", async () => {
		const { rpc, ledger } = setup();
		scriptCounts(rpc, 1, 1);
		scriptCounts(rpc, 9, 9);
		await ledger.initialize(initInput());
		await ledger.initialize({ ...initInput(), wallet: fixtureWallet({ chainId: 8453 }) });
		expect(ledger.snapshot(fixtureWallet()).nextNonce).toBe(1);
		expect(ledger.snapshot(fixtureWallet({ chainId: 8453 }))).toMatchObject({
			key: `nonce:8453:${TEST_ADDRESS.toLowerCase()}`,
			nextNonce: 9,
		});
	});

	it("clears a failed initialization after cleanup so a later call retries", async () => {
		const { rpc, ledger } = setup();
		rpc.enqueueReadError("eth_getTransactionCount", readFailure());
		rpc.enqueueReadError("eth_getTransactionCount", readFailure());
		scriptCounts(rpc, 2, 2);

		await expect(ledger.initialize(initInput())).rejects.toBeInstanceOf(RpcRequestError);
		expect(ledger.memoryStats()).toMatchObject({ wallets: 0, initializations: 0 });
		expect(ledger.snapshot(fixtureWallet()).initialized).toBe(false);
		await expect(ledger.initialize(initInput())).resolves.toMatchObject({ nextNonce: 2 });
	});

	it("waits for foreign pending work to clear when startupPending is wait", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 5, 7);
		scriptCounts(rpc, 7, 7);
		const initialization = ledger.initialize(initInput("wait"));

		await advanceSleep(clock, 1_000);
		await expect(initialization).resolves.toMatchObject({ latest: 7, nextNonce: 7 });
		expect(rpc.reads).toHaveLength(4);
	});

	it("rejects with UnreconciledWalletError once the wait deadline passes", async () => {
		const { clock, rpc, ledger } = setup();
		scriptDeadlineCounts(rpc, clock, { latest: 5, pending: 7, pairs: 4 });
		const control = fixtureControl({ deadlineMs: 2_500 });
		const outcome = ledger.initialize(initInput("wait", control)).catch((error) => error);

		await advanceSleep(clock, 1_000);
		await advanceSleep(clock, 1_000);
		await advanceSleep(clock, 500);
		const error = await outcome;
		expect(error).toBeInstanceOf(UnreconciledWalletError);
		expect(error.details).toEqual({
			wallet: fixtureWallet(),
			latestNonce: 5,
			pendingNonce: 7,
			timeoutMs: 2_500,
		});
		expect(rpc.reads).toHaveLength(6);
		expect(ledger.memoryStats()).toMatchObject({ wallets: 0, initializations: 0 });
	});

	it("reports the last observed gap when a poll read exhausts the wait deadline", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 5, 7);
		for (let i = 0; i < 2; i++) {
			rpc.enqueueReadStep("eth_getTransactionCount", async (input) => {
				clock.advance(5_000);
				throw new DeadlineExceededError({ stage: "read", deadlineMs: input.control.deadlineMs });
			});
		}
		const control = fixtureControl({ deadlineMs: 3_000 });
		const outcome = ledger.initialize(initInput("wait", control)).catch((error) => error);

		await advanceSleep(clock, 1_000);
		const error = await outcome;
		expect(error).toBeInstanceOf(UnreconciledWalletError);
		expect(error.details).toMatchObject({ latestNonce: 5, pendingNonce: 7, timeoutMs: 3_000 });
	});

	it("propagates poll read failures that happen before the deadline", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 5, 7);
		rpc.enqueueReadError("eth_getTransactionCount", readFailure());
		rpc.enqueueReadError("eth_getTransactionCount", readFailure());
		const outcome = ledger.initialize(initInput("wait")).catch((error) => error);

		await advanceSleep(clock, 1_000);
		expect(await outcome).toBeInstanceOf(RpcRequestError);
	});

	it("rejects immediately when startupPending is error", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 5, 7);
		const error = await ledger.initialize(initInput("error")).catch((caught) => caught);
		expect(error).toBeInstanceOf(UnreconciledWalletError);
		expect(error.details.timeoutMs).toBe(0);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("maps an abort during the startup wait to OperationCancelledError", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 5, 7);
		const abort = new AbortController();
		const control = fixtureControl({ signal: abort.signal, deadlineMs: 120_000 });
		const outcome = ledger.initialize(initInput("wait", control)).catch((error) => error);

		await vi.waitFor(() => expect(clock.pendingSleeps()).toBe(1));
		abort.abort();
		expect(await outcome).toBeInstanceOf(OperationCancelledError);
	});
});

describe("InMemoryNonceLedger reserve gating", () => {
	it("rejects reservations for a wallet that was never initialized", async () => {
		const { ledger } = setup();
		const reserve = ledger.reserve({
			wallet: fixtureWallet(),
			operationId: "op-1",
			control: fixtureControl(),
		});
		await expect(reserve).rejects.toBeInstanceOf(WalletNotInitializedError);
	});

	it("waits for an in-flight initialization before reserving", async () => {
		const { rpc, ledger } = setup();
		scriptCounts(rpc, 4, 4);
		void ledger.initialize(initInput());
		const reservation = await ledger.reserve({
			wallet: fixtureWallet(),
			operationId: "op-1",
			control: fixtureControl(),
		});
		expect(reservation.nonce).toBe(4);
	});

	it("creates no reservation for a cancelled or expired control", async () => {
		const { clock, rpc, ledger } = setup();
		scriptCounts(rpc, 0, 0);
		await ledger.initialize(initInput());
		const abort = new AbortController();
		abort.abort();
		const wallet = fixtureWallet();

		const cancelled = ledger.reserve({
			wallet,
			operationId: "op-1",
			control: fixtureControl({ signal: abort.signal }),
		});
		await expect(cancelled).rejects.toBeInstanceOf(OperationCancelledError);
		clock.advance(10_000);
		const expired = ledger.reserve({ wallet, operationId: "op-2", control: fixtureControl() });
		await expect(expired).rejects.toBeInstanceOf(DeadlineExceededError);
		expect(ledger.snapshot(wallet)).toMatchObject({ nextNonce: 0, reservations: [] });
	});
});
