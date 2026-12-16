import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import type { WalletIdentity } from "../../src/lifecycle-types.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureControl } from "../support/reliability-fixtures.js";

const WALLETS: WalletIdentity[] = Array.from({ length: 10 }, (_, index) => ({
	chainId: 1,
	address: `0x${(index + 1).toString(16).padStart(40, "0")}` as `0x${string}`,
}));
/** Arbitrum One dimension run: half the wallets pinned to an endpoint with ~800 ms send RTT. */
const SLOW = new Set(WALLETS.slice(0, 5).map((wallet) => wallet.address));
const serviceMs = (wallet: WalletIdentity) => (SLOW.has(wallet.address) ? 800 : 100);
const PREPARATION_TIMEOUT_MS = 30_000;
const ARRIVAL_INTERVAL_MS = 40;
const RUN_MS = 60_000;

interface RunResult {
	readonly deadlineFailures: number;
	readonly maxWaitMs: number;
	readonly perWallet: Map<string, number>;
}

function controller(clock: FakeClock): DefaultAdmissionController {
	return new DefaultAdmissionController({
		clock,
		executionWallets: WALLETS,
		maintenanceWallets: [],
		maxInFlight: 10_000,
		maxTrackedOperations: 10_000,
		maxQueuedSubmissions: 10_000,
		maintenanceSlots: 1,
	});
}

/** 25 tx/s for 60 s; each op holds its wallet gate for that wallet's send RTT. */
async function simulate(assign: (index: number) => WalletIdentity | undefined): Promise<RunResult> {
	const clock = new FakeClock();
	const target = controller(clock);
	const signal = new AbortController().signal;
	const result = { deadlineFailures: 0, maxWaitMs: 0, perWallet: new Map<string, number>() };
	const operation = async (index: number) => {
		const startedAt = clock.now();
		const lease = await target.admit({
			operationId: `op-${index}`,
			kind: "execution",
			wallet: assign(index),
			control: fixtureControl({ deadlineMs: startedAt + 120_000 }),
		});
		try {
			const gate = await target.enterWallet({
				lease,
				purpose: "initial",
				control: { signal, deadlineMs: startedAt + PREPARATION_TIMEOUT_MS },
			});
			result.maxWaitMs = Math.max(result.maxWaitMs, clock.now() - startedAt);
			const key = lease.wallet.address;
			result.perWallet.set(key, (result.perWallet.get(key) ?? 0) + 1);
			await clock.sleep({ durationMs: serviceMs(lease.wallet), signal });
			gate.release();
			await clock.sleep({ durationMs: 2_000, signal });
		} catch {
			result.deadlineFailures++;
		} finally {
			lease.release();
		}
	};
	const running: Promise<void>[] = [];
	for (let now = 0; now < RUN_MS + PREPARATION_TIMEOUT_MS + 5_000; now += 10) {
		if (now < RUN_MS && now % ARRIVAL_INTERVAL_MS === 0) running.push(operation(running.length));
		await new Promise((resolve) => setImmediate(resolve));
		clock.advance(10);
	}
	await Promise.all(running);
	return result;
}

describe("least-busy wallet selection", () => {
	it("round-robin assignment strands the slow wallets past the preparation deadline", async () => {
		const baseline = await simulate((index) => WALLETS[index % WALLETS.length]);
		expect(baseline.deadlineFailures).toBeGreaterThan(100);
	});

	it("keeps projected waits bounded and misses no deadline with the default selection", async () => {
		const run = await simulate(() => undefined);
		expect(run.deadlineFailures).toBe(0);
		expect(run.maxWaitMs).toBeLessThan(2_000);
		const slow = [...SLOW].reduce((sum, address) => sum + (run.perWallet.get(address) ?? 0), 0);
		const total = [...run.perWallet.values()].reduce((sum, count) => sum + count, 0);
		expect(total).toBe(RUN_MS / ARRIVAL_INTERVAL_MS);
		// Slow wallets still contribute, but well under half of the sends.
		expect(slow).toBeGreaterThan(0);
		expect(slow / total).toBeLessThan(0.3);
	});

	it("falls back to round-robin order when every wallet is idle", async () => {
		const clock = new FakeClock();
		const target = controller(clock);
		const picks: string[] = [];
		for (let index = 0; index < WALLETS.length; index++) {
			const lease = await target.admit({
				operationId: `idle-${index}`,
				kind: "execution",
				control: fixtureControl({ deadlineMs: 1_000_000 }),
			});
			picks.push(lease.wallet.address);
			lease.release();
		}
		expect(picks).toEqual(WALLETS.map((wallet) => wallet.address));
	});
});
