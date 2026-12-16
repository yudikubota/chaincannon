import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../support/fake-clock.js";
import {
	FakeContractError,
	FakeInvalidAdvanceError,
	FakeScriptExhaustedError,
	FakeSleepAbortedError,
} from "../support/fake-errors.js";
import { createNonceLedgerFake, createTransactionStoreFake } from "../support/fake-ledger-store.js";
import {
	createAdmissionControllerFake,
	createBroadcastEngineFake,
	createCancellationFactoryFake,
	createConfirmationTrackerFake,
	createTransactionPreparerFake,
	createWalletSignerFake,
} from "../support/fake-pipeline.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import {
	fixtureAttempt,
	fixtureControl,
	fixtureOperationRecord,
	fixtureQuote,
	fixtureRef,
	fixtureReservation,
	fixtureWallet,
	TEST_ADDRESS,
} from "../support/reliability-fixtures.js";

describe("FakeClock", () => {
	it("advances monotonic and epoch time and resolves sleeps at their deadline", async () => {
		const clock = new FakeClock(1_000);
		const sleep = clock.sleep({ durationMs: 10, signal: new AbortController().signal });
		clock.advance(9);
		expect(clock.pendingSleeps()).toBe(1);
		clock.advance(1);
		await sleep;
		expect(clock.now()).toBe(10);
		expect(clock.epochMs()).toBe(1_010);
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("rejects an abort and removes the pending waiter", async () => {
		const clock = new FakeClock();
		const controller = new AbortController();
		const sleep = clock.sleep({ durationMs: 100, signal: controller.signal });
		const rejected = expect(sleep).rejects.toBeInstanceOf(FakeSleepAbortedError);
		controller.abort();
		await rejected;
		expect(clock.pendingSleeps()).toBe(0);
	});

	it("rejects invalid time advances with a typed fake error", () => {
		const clock = new FakeClock();
		expect(() => clock.advance(-1)).toThrow(FakeInvalidAdvanceError);
		expect(() => clock.advance(Number.NaN)).toThrow(FakeInvalidAdvanceError);
		expect(clock.now()).toBe(0);
	});
});

describe("FakeRpcExecutor", () => {
	it("returns method-typed read scripts in order", async () => {
		const rpc = new FakeRpcExecutor(new FakeClock());
		const result = {
			endpointId: "rpc-1",
			endpointLabel: "https://rpc.invalid",
			value: 1n,
			observedAtMs: 0,
		};
		rpc.enqueueRead("eth_gasPrice", result);
		const input = {
			method: "eth_gasPrice",
			params: [],
			routing: { chainId: 1 },
			control: fixtureControl(),
		} as const;
		expect((await rpc.read(input)).value).toBe(1n);
		expect(rpc.reads).toHaveLength(1);
		await expect(rpc.read(input)).rejects.toBeInstanceOf(FakeScriptExhaustedError);
	});

	it("scripts a read failure followed by a controlled in-flight read", async () => {
		const rpc = new FakeRpcExecutor(new FakeClock());
		const input = {
			method: "eth_gasPrice",
			params: [],
			routing: { chainId: 1 },
			control: fixtureControl(),
		} as const;
		const result = {
			endpointId: "rpc-1",
			endpointLabel: "https://rpc.invalid",
			value: 2n,
			observedAtMs: 1,
		};
		const transient = new Error("temporary read failure");
		rpc.enqueueReadError("eth_gasPrice", transient);
		let resolveRead!: (value: typeof result) => void;
		rpc.enqueueReadStep("eth_gasPrice", async (received) => {
			expect(received).toBe(input);
			return new Promise<typeof result>((resolve) => {
				resolveRead = resolve;
			});
		});
		await expect(rpc.read(input)).rejects.toBe(transient);
		let settled = false;
		const pending = rpc.read(input).then((value) => {
			settled = true;
			return value;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		resolveRead(result);
		expect((await pending).value).toBe(2n);
		expect(rpc.reads).toHaveLength(2);
	});

	it("awaits beforeInvoke before exposing a scripted send result", async () => {
		const rpc = new FakeRpcExecutor(new FakeClock());
		const steps: string[] = [];
		rpc.enqueueSend({ kind: "accepted", via: "hash" });
		const evidence = await rpc.send({
			attempt: fixtureAttempt(),
			routing: { chainId: 1 },
			control: fixtureControl(),
			beforeInvoke: async (invocation) => {
				steps.push("committed");
				expect(invocation.hash).toBe("0xabc");
			},
		});
		expect(steps).toEqual(["committed"]);
		expect(rpc.callOrder).toEqual(["beforeInvoke", "send:result"]);
		expect(evidence).toMatchObject({ kind: "accepted", via: "hash", hash: "0xabc" });
		expect(rpc.invocations).toHaveLength(1);
	});

	it("holds the send response while beforeInvoke remains pending", async () => {
		const rpc = new FakeRpcExecutor(new FakeClock());
		rpc.enqueueSend({ kind: "accepted", via: "hash" });
		let releaseCommit!: () => void;
		const commit = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		let settled = false;
		const pending = rpc
			.send({
				attempt: fixtureAttempt(),
				routing: { chainId: 1 },
				control: fixtureControl(),
				beforeInvoke: () => commit,
			})
			.then((value) => {
				settled = true;
				return value;
			});
		await Promise.resolve();
		expect(rpc.callOrder).toEqual(["beforeInvoke"]);
		expect(settled).toBe(false);
		releaseCommit();
		expect((await pending).kind).toBe("accepted");
		expect(rpc.callOrder).toEqual(["beforeInvoke", "send:result"]);
	});
});

describe("typed interface factories", () => {
	it("provides configurable ledger, store, and admission spies", async () => {
		const reservation = fixtureReservation();
		const record = fixtureOperationRecord();
		const ledger = createNonceLedgerFake({ reserve: async () => reservation });
		const store = createTransactionStoreFake({ create: () => record });
		const lease = {
			leaseId: "lease-1",
			operationId: "op-1",
			wallet: fixtureWallet(),
			kind: "execution" as const,
			releaseActive: vi.fn(),
			release: vi.fn(),
		};
		const admission = createAdmissionControllerFake({ admit: async () => lease });
		expect(
			await ledger.reserve({
				wallet: fixtureWallet(),
				operationId: "op-1",
				control: fixtureControl(),
			}),
		).toBe(reservation);
		expect(store.create({ operationId: "op-1", wallet: fixtureWallet() })).toBe(record);
		expect(
			await admission.admit({ operationId: "op-1", kind: "execution", control: fixtureControl() }),
		).toBe(lease);
		expect(vi.mocked(ledger.reserve)).toHaveBeenCalledOnce();
		expect(vi.mocked(store.create)).toHaveBeenCalledOnce();
		expect(vi.mocked(admission.admit)).toHaveBeenCalledOnce();
		expect(() => ledger.snapshot(fixtureWallet())).toThrow(FakeContractError);
	});

	it("provides callable preparer, broadcaster, tracker, signer, and cancellation fakes", async () => {
		const attempt = fixtureAttempt();
		const quote = fixtureQuote();
		const preparer = createTransactionPreparerFake({
			quote: async () => quote,
			prepare: async () => attempt,
		});
		const broadcaster = createBroadcastEngineFake({
			broadcast: async () => ({ outcome: "accepted", hash: attempt.hash, evidence: [] }),
		});
		const tracker = createConfirmationTrackerFake({ start: () => {}, track: () => {} });
		const signer = createWalletSignerFake(TEST_ADDRESS, { sign: async () => attempt.serialized });
		const cancellation = createCancellationFactoryFake({
			create: (options) => ({
				control: { signal: new AbortController().signal, deadlineMs: options.deadlineMs },
				cancel: () => {},
				dispose: () => {},
			}),
		});
		const control = fixtureControl();
		expect(
			await preparer.quote({
				operationId: "op-1",
				wallet: fixtureWallet(),
				request: { to: TEST_ADDRESS },
				control,
			}),
		).toBe(quote);
		expect(
			await preparer.prepare({ quoted: quote, reservation: fixtureReservation(), signer, control }),
		).toBe(attempt);
		expect(
			(
				await broadcaster.broadcast({
					ref: fixtureRef(),
					attempt,
					family: [attempt],
					exposures: [],
					control,
					beforeInvoke: async () => {},
					onEvidence: async () => {},
				})
			).outcome,
		).toBe("accepted");
		tracker.start();
		tracker.track({ ref: fixtureRef(), revision: 0, trackingDeadlineMs: 1_000, expired: false });
		expect(vi.mocked(tracker.track)).toHaveBeenCalledOnce();
		expect(await signer.sign({ transaction: attempt.transaction, control })).toBe(
			attempt.serialized,
		);
		expect(cancellation.create({ deadlineMs: 1_000 }).control.deadlineMs).toBe(1_000);
	});
});
