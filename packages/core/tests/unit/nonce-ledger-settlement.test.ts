import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { InMemoryNonceLedger } from "../../src/defaults/nonce-ledger.js";
import {
	InvalidTransactionError,
	UnsafeNonceReleaseError,
	WalletPausedError,
} from "../../src/error-classes.js";
import type {
	InternalFinalityEvidence,
	InternalInclusionEvidence,
} from "../../src/lifecycle-types.js";
import type { NonceReservation } from "../../src/nonce-ledger-types.js";
import type { AttemptInvocation } from "../../src/rpc-types.js";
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
	const expose = async (reservation: NonceReservation, hash: Hash, outcome = "accepted") => {
		const inv: AttemptInvocation = { ...endpoint, hash, invocationId: hash, invokedAtMs: 0 };
		await ledger.commit({ reservation, invocation: inv });
		const evidence =
			outcome === "accepted"
				? { ...inv, kind: "accepted" as const, via: "hash" as const }
				: { ...inv, kind: "unknown" as const, cause: { name: "Timeout", message: "timeout" } };
		await ledger.recordBroadcastResult({ reservation, evidence });
	};
	return { ledger, reserve, expose };
}

function inclusion(hash: Hash, blockHash: Hash): InternalInclusionEvidence {
	return {
		...endpoint,
		receipt: {
			transactionHash: hash,
			blockNumber: 10,
			blockHash,
			status: 1,
			gasUsed: 21_000n,
			effectiveGasPrice: 1n,
		},
		blockTimestampSeconds: 1,
		observedAtMs: 0,
	};
}

function finality(
	hash: Hash,
	blockHash: Hash,
	canonicalBlockHash = blockHash,
): InternalFinalityEvidence {
	return {
		...inclusion(hash, blockHash),
		canonicalBlockHash,
		observedHead: { number: 11, hash: "0xhead", timestampSeconds: 2, gasLimit: 30_000_000n },
		confirmations: 1,
	};
}

const states = (ledger: InMemoryNonceLedger) =>
	ledger.snapshot(wallet).reservations.map((entry) => entry.state);

describe("InMemoryNonceLedger quarantine", () => {
	it("keeps nonce ownership, pauses allocation, and settles after late inclusion", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0", "unknown");
		await ledger.quarantine({ reservation, reason: "tracking-deadline" });

		expect(states(ledger)).toEqual(["quarantined"]);
		expect(ledger.snapshot(wallet).paused).toBe(true);
		await expect(
			ledger.releaseUnbroadcast({ reservation, reason: "cancelled" }),
		).rejects.toBeInstanceOf(UnsafeNonceReleaseError);
		const paused = await reserve("b").catch((error) => error);
		expect(paused).toBeInstanceOf(WalletPausedError);
		expect(paused.details.reason).toBe("quarantine");

		await ledger.markIncluded({ reservation, evidence: inclusion("0xa0", "0xb1") });
		expect(ledger.snapshot(wallet).paused).toBe(false);
		expect((await reserve("c")).nonce).toBe(1);
		await ledger.settle({ reservation, evidence: finality("0xa0", "0xb1") });
		expect(states(ledger)).toEqual(["reserved"]);
		expect(ledger.snapshot(wallet).latest).toBe(1);
	});

	it("settles a quarantined reservation directly from final evidence", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0", "unknown");
		await ledger.quarantine({ reservation, reason: "broadcast-budget" });
		await ledger.settle({ reservation, evidence: finality("0xa0", "0xb1") });
		expect(ledger.snapshot(wallet)).toMatchObject({ paused: false, reservations: [] });
	});
});

describe("InMemoryNonceLedger reorg handling", () => {
	it("ignores reopen for a moved inclusion and reopens the current one", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0");
		const original = inclusion("0xa0", "0xb1");
		const moved = inclusion("0xa0", "0xb2");
		await ledger.markIncluded({ reservation, evidence: original });
		await ledger.markIncluded({ reservation, evidence: moved });

		await ledger.reopen({ reservation, previousInclusion: original, quarantined: false });
		expect(states(ledger)).toEqual(["included"]);
		await ledger.reopen({ reservation, previousInclusion: moved, quarantined: false });
		expect(states(ledger)).toEqual(["exposed"]);
		expect(ledger.snapshot(wallet).paused).toBe(false);
	});

	it("reinstates quarantine when an expired operation's inclusion is reorged out", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0", "unknown");
		await ledger.quarantine({ reservation, reason: "tracking-deadline" });
		const included = inclusion("0xa0", "0xb1");
		await ledger.markIncluded({ reservation, evidence: included });
		await ledger.reopen({ reservation, previousInclusion: included, quarantined: true });
		expect(states(ledger)).toEqual(["quarantined"]);
		expect(ledger.snapshot(wallet).paused).toBe(true);
	});
});

describe("InMemoryNonceLedger settle", () => {
	it("rejects evidence for an unknown hash or a non-canonical block", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0");
		await expect(
			ledger.markIncluded({ reservation, evidence: inclusion("0xff", "0xb1") }),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		await expect(
			ledger.settle({ reservation, evidence: finality("0xa0", "0xb1", "0xb9") }),
		).rejects.toBeInstanceOf(InvalidTransactionError);
		expect(states(ledger)).toEqual(["exposed"]);
	});

	it("is idempotent once the reservation is pruned", async () => {
		const { ledger, reserve, expose } = await setup();
		const reservation = await reserve("a");
		await expose(reservation, "0xa0");
		await ledger.settle({ reservation, evidence: finality("0xa0", "0xb1") });
		await expect(
			ledger.settle({ reservation, evidence: finality("0xa0", "0xb1") }),
		).resolves.toBeUndefined();
	});

	it("returns retained state to baseline after many operations settle or release", async () => {
		const { ledger, reserve, expose } = await setup();
		const baseline = ledger.memoryStats();
		for (let index = 0; index < 300; index++) {
			const reservation = await reserve(`op-${index}`);
			if (index % 5 === 3) {
				await ledger.releaseUnbroadcast({ reservation, reason: "preparation-failed" });
				continue;
			}
			const hash: Hash = `0x${index.toString(16).padStart(4, "0")}`;
			await expose(reservation, hash);
			await ledger.markIncluded({ reservation, evidence: inclusion(hash, "0xb1") });
			await ledger.settle({ reservation, evidence: finality(hash, "0xb1") });
		}
		expect(ledger.memoryStats()).toEqual(baseline);
		expect(ledger.snapshot(wallet)).toMatchObject({ nextNonce: 240, reservations: [] });
	});
});
