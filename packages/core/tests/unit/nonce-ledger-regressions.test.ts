import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import { UnsafeNonceReleaseError, WalletPausedError } from "../../src/error-classes.js";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
} from "../../src/lifecycle-types.js";
import type { NonceReservation, ReconciliationAction } from "../../src/nonce-ledger-types.js";
import type { AttemptInvocation, BroadcastEvidence } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const endpoint = { endpointId: "fake-rpc", endpointLabel: "https://fake-rpc.invalid" };
const wallet = fixtureWallet();
let invocationSeq = 0;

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
		ledger.reconcile({
			wallet,
			observation: { ...endpoint, wallet, latest, pending, observedAtMs: 0 },
			observedRevision,
		});
	const accept = async (reservation: NonceReservation, hash: Hash) => {
		const inv = invocation(hash);
		await ledger.commit({ reservation, invocation: inv });
		await ledger.recordBroadcastResult({ reservation, evidence: accepted(inv) });
	};
	const revision = () => ledger.snapshot(wallet).revision;
	return { ledger, reserve, reconcile, accept, revision };
}

function invocation(hash: Hash): AttemptInvocation {
	invocationSeq += 1;
	return { ...endpoint, hash, invocationId: `inv-${invocationSeq}`, invokedAtMs: 0 };
}

const accepted = (inv: AttemptInvocation): BroadcastEvidence => ({
	...inv,
	kind: "accepted",
	via: "hash",
});

function inclusion(hash: Hash, blockHash: Hash): InternalInclusionEvidence {
	const receipt = {
		transactionHash: hash,
		blockNumber: 10,
		blockHash,
		status: 1 as const,
		gasUsed: 21_000n,
		effectiveGasPrice: 1n,
	};
	return { ...endpoint, receipt, blockTimestampSeconds: 1, observedAtMs: 0 };
}

function finality(hash: Hash, blockHash: Hash): InternalFinalityEvidence {
	return {
		...inclusion(hash, blockHash),
		canonicalBlockHash: blockHash,
		observedHead: { number: 11, hash: "0xhead", timestampSeconds: 2, gasLimit: 30_000_000n },
		confirmations: 1,
	};
}

const summarize = (actions: readonly ReconciliationAction[]) =>
	actions.map((action) => `${action.kind}:${action.reservation.nonce}`);

describe("provisional counts vs finalized watermark", () => {
	it("restores repair eligibility after a reorg lowers latest", async () => {
		const { reserve, reconcile, accept, revision } = await setup();
		await accept(await reserve("a"), "0xa0");
		expect(summarize((await reconcile(1, 1, revision())).actions)).toEqual(["lookup:0"]);

		const reorged = await reconcile(0, 0, revision());
		expect(summarize(reorged.actions)).toEqual(["repair:0"]);
		expect(reorged.snapshot.latest).toBe(0);
		expect(reorged.snapshot.reservations.map((entry) => entry.state)).toEqual(["exposed"]);
	});

	it("restores repair eligibility after inclusion is reopened", async () => {
		const { ledger, reserve, reconcile, accept, revision } = await setup();
		const reservation = await reserve("a");
		await accept(reservation, "0xa0");
		const included = inclusion("0xa0", "0xb1");
		await ledger.markIncluded({ reservation, evidence: included });
		await reconcile(1, 1, revision());
		await ledger.reopen({ reservation, previousInclusion: included, quarantined: false });

		expect(summarize((await reconcile(0, 0, revision())).actions)).toEqual(["repair:0"]);
	});

	it("keeps finalized consumption when a lagging endpoint reports a lower latest", async () => {
		const { ledger, reserve, reconcile, accept, revision } = await setup();
		const released = await reserve("a");
		const settled = await reserve("b");
		await ledger.releaseUnbroadcast({ reservation: released, reason: "cancelled" });
		await accept(settled, "0xa1");
		await ledger.settle({ reservation: settled, evidence: finality("0xa1", "0xb1") });

		const lagging = await reconcile(0, 0, revision());
		expect(lagging.actions).toEqual([]);
		expect(lagging.snapshot).toMatchObject({ latest: 2, reusableNonces: [], nextNonce: 2 });
		expect((await reserve("c")).nonce).toBe(2);
	});
});

describe("stale observations in planning", () => {
	it("plans from the fresher stored pending count, not a stale input", async () => {
		const { reserve, reconcile, accept, revision } = await setup();
		await accept(await reserve("a"), "0xa0");
		const staleRead = revision();
		await reserve("b");

		expect((await reconcile(0, 1, revision())).actions).toEqual([]);
		const stale = await reconcile(0, 0, staleRead);
		expect(stale.actions).toEqual([]);
		expect(stale.snapshot).toMatchObject({ pending: 1, paused: false });
	});
});

describe("nonce-gap pause", () => {
	it("pauses allocation with repair planning until acceptance restores continuity", async () => {
		const { ledger, reserve, reconcile, accept, revision } = await setup();
		const zero = await reserve("a");
		const one = await reserve("b");
		await accept(zero, "0xa0");
		await accept(one, "0xa1");

		const plan = await reconcile(0, 0, revision());
		expect(summarize(plan.actions)).toEqual(["repair:0", "repair:1"]);
		expect(plan.snapshot.paused).toBe(true);
		const paused = await reserve("c").catch((error) => error);
		expect(paused).toBeInstanceOf(WalletPausedError);
		expect(paused.details.reason).toBe("nonce-gap");

		await accept(zero, "0xa0");
		expect(ledger.snapshot(wallet).paused).toBe(true);
		await accept(one, "0xa1");
		expect(ledger.snapshot(wallet).paused).toBe(false);
		expect((await reserve("d")).nonce).toBe(2);
	});

	it("ignores a replayed acceptance callback from before the gap", async () => {
		const { ledger, reserve, reconcile, revision } = await setup();
		const zero = await reserve("a");
		const inv = invocation("0xa0");
		await ledger.commit({ reservation: zero, invocation: inv });
		await ledger.recordBroadcastResult({ reservation: zero, evidence: accepted(inv) });
		await reconcile(0, 0, revision());
		const before = revision();

		await ledger.commit({ reservation: zero, invocation: inv });
		await ledger.recordBroadcastResult({ reservation: zero, evidence: accepted(inv) });
		expect(ledger.snapshot(wallet)).toMatchObject({ paused: true, revision: before });
		const paused = await reserve("b").catch((error) => error);
		expect(paused).toBeInstanceOf(WalletPausedError);
		expect(summarize((await reconcile(0, 0, revision())).actions)).toEqual(["repair:0"]);
	});

	it("ignores a straggling acceptance for an attempt that is not the current invocation", async () => {
		const { ledger, reserve, reconcile, accept, revision } = await setup();
		const zero = await reserve("a");
		await accept(zero, "0xa0");
		await reconcile(0, 0, revision());

		const rebroadcast = invocation("0xa0");
		await ledger.commit({ reservation: zero, invocation: rebroadcast });
		const straggler = invocation("0xa0");
		await ledger.recordBroadcastResult({ reservation: zero, evidence: accepted(straggler) });
		expect(ledger.snapshot(wallet).paused).toBe(true);

		await ledger.recordBroadcastResult({ reservation: zero, evidence: accepted(rebroadcast) });
		expect(ledger.snapshot(wallet).paused).toBe(false);
	});

	it("clears the gap when a fresh read shows the nonce back in the mempool or included", async () => {
		const { ledger, reserve, reconcile, accept, revision } = await setup();
		const zero = await reserve("a");
		const one = await reserve("b");
		await accept(zero, "0xa0");
		await accept(one, "0xa1");
		await reconcile(0, 0, revision());

		await ledger.markIncluded({ reservation: zero, evidence: inclusion("0xa0", "0xb1") });
		expect(ledger.snapshot(wallet).paused).toBe(true);
		const restored = await reconcile(0, 2, revision());
		expect(restored.actions).toEqual([]);
		expect(restored.snapshot.paused).toBe(false);
	});
});

describe("owned copies", () => {
	it("returns frozen snapshots so callers cannot fake release safety", async () => {
		const { ledger, reserve, accept } = await setup();
		const reservation = await reserve("a");
		await accept(reservation, "0xa0");
		const [entry] = ledger.snapshot(wallet).reservations;

		expect(() => {
			(entry.exposures[0] as { accepted: boolean }).accepted = false;
		}).toThrow(TypeError);
		expect(() => {
			(reservation as { nonce: number }).nonce = 9;
		}).toThrow(TypeError);
		expect(Object.isFrozen(ledger.snapshot(wallet).wallet)).toBe(true);
		await expect(
			ledger.releaseUnbroadcast({ reservation, reason: "cancelled" }),
		).rejects.toBeInstanceOf(UnsafeNonceReleaseError);
	});

	it("copies retained inputs so later caller mutation has no effect", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const inv = invocation("0xa0");
		const evidence = accepted(inv) as { kind: string; endpointLabel: string };
		await ledger.commit({ reservation, invocation: inv });
		await ledger.recordBroadcastResult({ reservation, evidence: evidence as BroadcastEvidence });
		evidence.kind = "rejected";
		evidence.endpointLabel = "https://mutated.invalid";

		const [exposure] = ledger.snapshot(wallet).reservations[0].exposures;
		expect(exposure.lastEvidence).toMatchObject({
			kind: "accepted",
			endpointLabel: endpoint.endpointLabel,
		});
		expect(exposure.accepted).toBe(true);
	});

	it("does not alias the caller's wallet identity", async () => {
		const clock = new FakeClock();
		const rpc = new FakeRpcExecutor(clock);
		for (let i = 0; i < 2; i++) {
			rpc.enqueueRead("eth_getTransactionCount", { ...endpoint, value: 0, observedAtMs: 0 });
		}
		const ledger = new InMemoryNonceLedger({ clock, rpc, startupPollIntervalMs: 1_000 });
		const identity = { ...fixtureWallet(), extra: "not retained" };
		await ledger.initialize({
			wallet: identity,
			startupPending: "wait",
			control: fixtureControl(),
		});
		identity.chainId = 99;

		const snapshot = ledger.snapshot(fixtureWallet());
		expect(snapshot.wallet).toEqual(fixtureWallet());
		expect(snapshot.wallet).not.toBe(identity);
	});
});
