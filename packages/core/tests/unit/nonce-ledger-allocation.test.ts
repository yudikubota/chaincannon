import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import {
	InvalidTransactionError,
	OperationNotFoundError,
	UnsafeNonceReleaseError,
} from "../../src/error-classes.js";
import type { NonceReservation } from "../../src/nonce-ledger-types.js";
import type { AttemptInvocation, BroadcastEvidence, RejectionCode } from "../../src/rpc-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeRpcExecutor } from "../support/fake-rpc-executor.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const endpoint = { endpointId: "fake-rpc", endpointLabel: "https://fake-rpc.invalid" };
const cause = { name: "RpcError", message: "sanitized" };

async function setup(startNonce = 0) {
	const clock = new FakeClock();
	const rpc = new FakeRpcExecutor(clock);
	for (let i = 0; i < 2; i++) {
		rpc.enqueueRead("eth_getTransactionCount", { ...endpoint, value: startNonce, observedAtMs: 0 });
	}
	const ledger = new InMemoryNonceLedger({ clock, rpc, startupPollIntervalMs: 1_000 });
	await ledger.initialize({
		wallet: fixtureWallet(),
		startupPending: "wait",
		control: fixtureControl(),
	});
	const reserve = (operationId: string) =>
		ledger.reserve({ wallet: fixtureWallet(), operationId, control: fixtureControl() });
	return { ledger, reserve };
}

function invocation(hash: Hash, invocationId: string): AttemptInvocation {
	return { ...endpoint, hash, invocationId, invokedAtMs: 0 };
}

const accepted = (inv: AttemptInvocation): BroadcastEvidence => ({
	...inv,
	kind: "accepted",
	via: "hash",
});
const unknown = (inv: AttemptInvocation): BroadcastEvidence => ({ ...inv, kind: "unknown", cause });
const rejected = (inv: AttemptInvocation, code: RejectionCode): BroadcastEvidence => ({
	...inv,
	kind: "rejected",
	rejection: { code, cause },
});

describe("InMemoryNonceLedger reserve", () => {
	it("hands out distinct contiguous nonces to concurrent callers", async () => {
		const { reserve } = await setup(4);
		const reservations = await Promise.all(
			Array.from({ length: 25 }, (_, index) => reserve(`op-${index}`)),
		);
		const nonces = reservations.map((r) => r.nonce).sort((a, b) => a - b);
		expect(nonces).toEqual(Array.from({ length: 25 }, (_, index) => index + 4));
		expect(new Set(reservations.map((r) => r.reservationId)).size).toBe(25);
	});

	it("reuses definitely unbroadcast nonces smallest first, then resumes at the frontier", async () => {
		const { ledger, reserve } = await setup();
		const [zero, one, two] = [await reserve("a"), await reserve("b"), await reserve("c")];
		await ledger.releaseUnbroadcast({ reservation: two, reason: "cancelled" });
		await ledger.releaseUnbroadcast({ reservation: zero, reason: "preparation-failed" });
		expect(ledger.snapshot(fixtureWallet()).reusableNonces).toEqual([0, 2]);

		const reused = [await reserve("d"), await reserve("e"), await reserve("f")];
		expect(reused.map((r) => r.nonce)).toEqual([0, 2, 3]);
		expect(one.nonce).toBe(1);
		expect(ledger.memoryStats().reusable).toBe(0);
	});

	it("allows release after every invocation was definitively rejected", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const first = invocation("0xa1", "inv-1");
		const second = invocation("0xa1", "inv-2");
		await ledger.commit({ reservation, invocation: first });
		await ledger.recordBroadcastResult({
			reservation,
			evidence: rejected(first, "gas-underpriced"),
		});
		await ledger.commit({ reservation, invocation: second });
		await ledger.recordBroadcastResult({
			reservation,
			evidence: rejected(second, "insufficient-funds"),
		});

		await ledger.releaseUnbroadcast({ reservation, reason: "definitively-rejected" });
		expect((await reserve("b")).nonce).toBe(0);
	});

	it("records commits idempotently per invocation ID", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const inv = invocation("0xa1", "inv-1");
		await ledger.commit({ reservation, invocation: inv });
		await ledger.commit({ reservation, invocation: inv });
		await ledger.recordBroadcastResult({ reservation, evidence: accepted(inv) });
		await ledger.recordBroadcastResult({ reservation, evidence: accepted(inv) });

		const [entry] = ledger.snapshot(fixtureWallet()).reservations;
		expect(entry.state).toBe("exposed");
		expect(entry.exposures).toEqual([
			expect.objectContaining({ invocationCount: 1, accepted: true, pendingInvocation: undefined }),
		]);
	});
});

describe("InMemoryNonceLedger releaseUnbroadcast safety", () => {
	async function expectUnsafe(
		ledger: InMemoryNonceLedger,
		reservation: NonceReservation,
	): Promise<void> {
		const release = ledger.releaseUnbroadcast({ reservation, reason: "definitively-rejected" });
		await expect(release).rejects.toBeInstanceOf(UnsafeNonceReleaseError);
		const owned = ledger.snapshot(fixtureWallet()).reservations;
		expect(owned.map((entry) => entry.reservation.reservationId)).toContain(
			reservation.reservationId,
		);
	}

	it("refuses while an invocation has no recorded result", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		await ledger.commit({ reservation, invocation: invocation("0xa1", "inv-1") });
		await expectUnsafe(ledger, reservation);
	});

	it("refuses after acceptance", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const inv = invocation("0xa1", "inv-1");
		await ledger.commit({ reservation, invocation: inv });
		await ledger.recordBroadcastResult({ reservation, evidence: accepted(inv) });
		await expectUnsafe(ledger, reservation);
	});

	it("keeps uncertainty sticky when a later attempt is definitively rejected", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const first = invocation("0xa1", "inv-1");
		const later = invocation("0xa2", "inv-2");
		await ledger.commit({ reservation, invocation: first });
		await ledger.recordBroadcastResult({ reservation, evidence: unknown(first) });
		await ledger.commit({ reservation, invocation: later });
		await ledger.recordBroadcastResult({
			reservation,
			evidence: rejected(later, "gas-underpriced"),
		});
		await ledger.recordBroadcastResult({
			reservation,
			evidence: rejected(first, "gas-underpriced"),
		});

		await expectUnsafe(ledger, reservation);
		const exposures = ledger.snapshot(fixtureWallet()).reservations[0].exposures;
		expect(exposures.find((exposure) => exposure.hash === "0xa1")?.uncertain).toBe(true);
		expect((await reserve("b")).nonce).toBe(1);
	});

	it("treats an unfinished earlier invocation as uncertain once another starts", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const first = invocation("0xa1", "inv-1");
		const second = invocation("0xa1", "inv-2");
		await ledger.commit({ reservation, invocation: first });
		await ledger.commit({ reservation, invocation: second });
		await ledger.recordBroadcastResult({
			reservation,
			evidence: rejected(second, "intrinsic-gas"),
		});
		await expectUnsafe(ledger, reservation);
	});

	it.each<RejectionCode>(["nonce-too-low", "replacement-underpriced"])(
		"refuses after a %s rejection, which means the nonce is occupied",
		async (code) => {
			const { ledger, reserve } = await setup();
			const reservation = await reserve("a");
			const inv = invocation("0xa1", "inv-1");
			await ledger.commit({ reservation, invocation: inv });
			await ledger.recordBroadcastResult({ reservation, evidence: rejected(inv, code) });
			await expectUnsafe(ledger, reservation);
		},
	);
});

describe("InMemoryNonceLedger reservation identity", () => {
	it("rejects unknown reservations and mismatched identity", async () => {
		const { ledger, reserve } = await setup();
		const reservation = await reserve("a");
		const inv = invocation("0xa1", "inv-1");

		const ghost = { ...reservation, reservationId: "missing" };
		await expect(ledger.commit({ reservation: ghost, invocation: inv })).rejects.toBeInstanceOf(
			OperationNotFoundError,
		);
		const wrongNonce = { ...reservation, nonce: 7 };
		await expect(
			ledger.commit({ reservation: wrongNonce, invocation: inv }),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		const wrongOperation = { ...reservation, operationId: "other" };
		await expect(
			ledger.releaseUnbroadcast({ reservation: wrongOperation, reason: "cancelled" }),
		).rejects.toBeInstanceOf(InvalidTransactionError);
	});
});
