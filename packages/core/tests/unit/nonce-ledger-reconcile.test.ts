import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import { InvalidTransactionError, WalletPausedError } from "../../src/error-classes.js";
import type { NonceReservation, ReconciliationAction } from "../../src/nonce-ledger-types.js";
import type { AttemptInvocation, NonceObservation } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const endpoint = { endpointId: "fake-rpc", endpointLabel: "https://fake-rpc.invalid" };
const wallet = fixtureWallet();

async function setup() {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	for (let i = 0; i < 2; i++) {
		rpc.enqueueRead("eth_getTransactionCount", { ...endpoint, value: 0, observedAtMs: 0 });
	}
	const ledger = new InMemoryNonceLedger({ clock, rpc, startupPollIntervalMs: 1_000 });
	await ledger.initialize({ wallet, startupPending: "wait", control: fixtureControl() });
	const reserve = (operationId: string) =>
		ledger.reserve({ wallet, operationId, control: fixtureControl() });
	const reconcile = (latest: number, pending: number, observedRevision: number) =>
		ledger.reconcile({ wallet, observation: observation(latest, pending), observedRevision });
	const accept = async (reservation: NonceReservation, hash: Hash) => {
		const inv: AttemptInvocation = { ...endpoint, hash, invocationId: hash, invokedAtMs: 0 };
		await ledger.commit({ reservation, invocation: inv });
		await ledger.recordBroadcastResult({
			reservation,
			evidence: { ...inv, kind: "accepted", via: "hash" },
		});
	};
	const revision = () => ledger.snapshot(wallet).revision;
	return { ledger, reserve, reconcile, accept, revision };
}

function observation(latest: number, pending: number): NonceObservation {
	return { ...endpoint, wallet, latest, pending, observedAtMs: 0 };
}

const summarize = (actions: readonly ReconciliationAction[]) =>
	actions.map((action) => `${action.kind}:${action.reservation.nonce}`);

describe("InMemoryNonceLedger reconcile", () => {
	it("never reallocates an outstanding nonce when racing with reserve", async () => {
		const { ledger, reserve, reconcile, revision } = await setup();
		const readAt = revision();
		const racing = await Promise.all([
			reserve("a"),
			reconcile(0, 0, readAt),
			reserve("b"),
			reconcile(0, 0, readAt),
			reserve("c"),
		]);
		const later = [await reserve("d"), await reserve("e")];
		const reservations = [racing[0], racing[2], racing[4], ...later] as NonceReservation[];

		expect(reservations.map((r) => r.nonce)).toEqual([0, 1, 2, 3, 4]);
		expect(ledger.snapshot(wallet)).toMatchObject({ nextNonce: 5, latest: 0 });
		expect(ledger.snapshot(wallet).reservations).toHaveLength(5);
	});

	it("ignores stale pending counts and never repairs evidence newer than the read", async () => {
		const { reserve, reconcile, accept, revision } = await setup();
		const staleRead = revision();
		const zero = await reserve("a");
		const one = await reserve("b");
		await accept(zero, "0xa0");
		await accept(one, "0xa1");

		const fresh = await reconcile(0, 2, revision());
		expect(fresh.actions).toEqual([]);
		const stale = await reconcile(0, 0, staleRead);
		expect(stale.actions).toEqual([]);
		expect(stale.snapshot).toMatchObject({ pending: 2, latest: 0, nextNonce: 2 });
		expect(stale.snapshot.reservations.map((entry) => entry.state)).toEqual(["exposed", "exposed"]);
	});

	it("plans repairs for accepted nonces missing from a fresh pending count, earliest first", async () => {
		const { reserve, reconcile, accept, revision } = await setup();
		const reservations = [await reserve("a"), await reserve("b"), await reserve("c")];
		for (const [index, reservation] of reservations.entries()) {
			await accept(reservation, `0xa${index}`);
		}
		const plan = await reconcile(0, 0, revision());
		expect(summarize(plan.actions)).toEqual(["repair:0", "repair:1", "repair:2"]);
		expect(plan.snapshot.reservations).toHaveLength(3);
		expect(plan.snapshot.nextNonce).toBe(3);
	});

	it("asks for a receipt lookup when the chain consumed an exposed nonce", async () => {
		const { reserve, reconcile, accept, revision } = await setup();
		await accept(await reserve("a"), "0xa0");
		await reserve("b");
		const plan = await reconcile(1, 1, revision());
		expect(summarize(plan.actions)).toEqual(["lookup:0"]);
		expect(plan.snapshot.paused).toBe(false);
	});

	it("flags a conflict and pauses when the chain consumed a never-exposed nonce", async () => {
		const { ledger, reserve, reconcile, revision } = await setup();
		const zero = await reserve("a");
		const plan = await reconcile(1, 1, revision());
		expect(summarize(plan.actions)).toEqual(["conflict:0"]);
		expect(plan.snapshot.paused).toBe(true);
		const paused = await reserve("b").catch((error) => error);
		expect(paused).toBeInstanceOf(WalletPausedError);
		expect(paused.details.reason).toBe("nonce-conflict");

		await ledger.releaseUnbroadcast({ reservation: zero, reason: "cancelled" });
		expect(ledger.snapshot(wallet)).toMatchObject({ paused: false, reusableNonces: [0] });
		expect((await reserve("c")).nonce).toBe(1);
	});

	it("never lowers the frontier and holds released nonces while provisionally consumed", async () => {
		const { ledger, reserve, reconcile, revision } = await setup();
		const zero = await reserve("a");
		await ledger.releaseUnbroadcast({ reservation: zero, reason: "cancelled" });
		const plan = await reconcile(5, 5, revision());
		expect(plan.snapshot).toMatchObject({ nextNonce: 5, reusableNonces: [0], latest: 5 });
		expect((await reserve("b")).nonce).toBe(5);

		const reorged = await reconcile(0, 0, revision());
		expect(reorged.snapshot).toMatchObject({ nextNonce: 6, latest: 0 });
		expect((await reserve("c")).nonce).toBe(0);
	});

	it("rejects observations for another wallet", async () => {
		const { ledger, revision } = await setup();
		const other = { ...observation(0, 0), wallet: fixtureWallet({ chainId: 10 }) };
		const plan = ledger.reconcile({ wallet, observation: other, observedRevision: revision() });
		await expect(plan).rejects.toBeInstanceOf(InvalidTransactionError);
	});
});
