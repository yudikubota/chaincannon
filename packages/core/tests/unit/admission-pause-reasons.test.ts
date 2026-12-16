import { describe, expect, it } from "vitest";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import {
	DeadlineExceededError,
	QueueCapacityError,
	WalletPausedError,
} from "../../src/error-classes.js";
import type { WalletPause } from "../../src/interfaces/admission-controller.js";
import { FakeClock } from "../support/fake-clock.js";
import { FakeContractError } from "../support/fake-errors.js";
import { fixtureControl, fixtureWallet } from "../support/reliability-fixtures.js";

const wallet = fixtureWallet();
const reasons: WalletPause["reason"][] = ["funding", "nonce-gap", "nonce-conflict", "quarantine"];

function setup() {
	const clock = new FakeClock();
	const admission = new DefaultAdmissionController({
		clock,
		executionWallets: [wallet],
		maintenanceWallets: [],
		maxInFlight: 1,
		maxTrackedOperations: 2,
		maxQueuedSubmissions: 1,
		maintenanceSlots: 1,
	});
	const admit = (deadlineMs = clock.now() + 1) =>
		admission.admit({
			operationId: "new",
			wallet,
			kind: "execution",
			control: fixtureControl({ deadlineMs }),
		});
	/** Self-healing pauses wait, so the pause is reported at the admission deadline. */
	const rejection = async () => {
		const pending = admit().catch((error: unknown) => error);
		clock.advance(1);
		return pending;
	};
	return { admission, admit, rejection, clock };
}

describe("explicit-wallet pause reasons", () => {
	it.each(reasons)("reports the active %s owner", async (reason) => {
		const f = setup();
		f.admission.pause({ operationId: "owner", leaseId: "lease", wallet, reason });
		const error = await f.rejection();
		if (reason === "nonce-conflict") {
			expect(error).toBeInstanceOf(WalletPausedError);
			expect(error).toMatchObject({ details: { wallet, reason } });
		} else {
			expect(error).toBeInstanceOf(DeadlineExceededError);
			expect(error).toMatchObject({ details: { stage: "admission", pausedReason: reason } });
		}
		expect(f.admission.stats()).toMatchObject({ active: 0, tracked: 0 });
	});

	it("reports the oldest remaining owner and preserves other owners when one resumes", async () => {
		const f = setup();
		const first = { operationId: "first", leaseId: "lease", wallet, reason: "funding" } as const;
		const second = {
			operationId: "second",
			leaseId: "lease",
			wallet,
			reason: "nonce-gap",
		} as const;
		f.admission.pause(first);
		f.admission.pause(second);
		f.admission.pause(first);
		expect(await f.rejection()).toMatchObject({ details: { pausedReason: "funding" } });
		f.admission.resume({ ...first, operationId: "unrelated" });
		expect(await f.rejection()).toMatchObject({ details: { pausedReason: "funding" } });
		f.admission.resume(first);
		expect(await f.rejection()).toMatchObject({ details: { pausedReason: "nonce-gap" } });
		f.admission.resume(second);
		const lease = await f.admit();
		lease.release();
	});

	it("reports the active reason when a previously queued explicit admission is paused", async () => {
		const f = setup();
		const lease = await f.admit();
		const pending = f.admit();
		const rejected = expect(pending).rejects.toMatchObject({
			details: { reason: "nonce-conflict" },
		});
		f.admission.pause({
			operationId: "conflict",
			leaseId: "lease",
			wallet,
			reason: "nonce-conflict",
		});
		await rejected;
		lease.release();
		expect(f.admission.stats()).toMatchObject({ queued: 0, active: 0, tracked: 0 });
	});

	it("fails fast on a pinned wallet with a pause that does not clear on its own", async () => {
		const f = setup();
		f.admission.pause({ operationId: "c", leaseId: "lease", wallet, reason: "nonce-conflict" });
		await expect(f.admit(f.clock.now() + 60_000)).rejects.toMatchObject({
			details: { reason: "nonce-conflict" },
		});
	});

	it("admits a waiting send when its self-healing pause lifts", async () => {
		const f = setup();
		const pause = { operationId: "fund", leaseId: "lease", wallet, reason: "funding" } as const;
		f.admission.pause(pause);
		const pending = f.admit(f.clock.now() + 60_000);
		expect(f.admission.stats()).toMatchObject({ queued: 1, active: 0 });
		f.admission.resume(pause);
		const lease = await pending;
		expect(lease.wallet).toEqual(wallet);
		lease.release();
	});

	it("names the pause that will not clear when a self-healing owner is older", async () => {
		const f = setup();
		f.admission.pause({ operationId: "q", leaseId: "lease", wallet, reason: "quarantine" });
		f.admission.pause({ operationId: "c", leaseId: "lease", wallet, reason: "nonce-conflict" });
		await expect(f.admit(f.clock.now() + 60_000)).rejects.toMatchObject({
			details: { reason: "nonce-conflict" },
		});
	});
});

describe("pause waiters and open wallets", () => {
	const wallets = [1, 2, 3].map((index) =>
		fixtureWallet({ address: `0x${String(index).repeat(40)}` as const }),
	);

	it("grants open wallets immediately while pinned waiters queue behind a quarantine", async () => {
		const [w1, w2] = wallets;
		if (!w1 || !w2) throw new FakeContractError("fixture wallets missing");
		const admission = new DefaultAdmissionController({
			clock: new FakeClock(),
			executionWallets: wallets,
			maintenanceWallets: [],
			maxInFlight: 10,
			maxTrackedOperations: 20,
			maxQueuedSubmissions: 5,
			maintenanceSlots: 1,
		});
		const control = fixtureControl({ deadlineMs: 60_000 });
		admission.pause({ operationId: "stuck", leaseId: "lease", wallet: w1, reason: "quarantine" });
		const pinned = (operationId: string, target = w1) =>
			admission.admit({ operationId, wallet: target, kind: "execution", control });
		const waiters = Array.from({ length: 5 }, (_, index) => pinned(`w1-${index}`));
		await expect(pinned("w1-overflow")).rejects.toBeInstanceOf(QueueCapacityError);
		const free = await admission.admit({ operationId: "any", kind: "execution", control });
		expect(free.wallet).not.toEqual(w1);
		const onW2 = await pinned("w2", w2);
		expect(onW2.wallet).toEqual(w2);
		expect(admission.stats()).toMatchObject({ active: 2, queued: 5 });
		admission.resume({ operationId: "stuck", leaseId: "lease", wallet: w1, reason: "quarantine" });
		const leases = await Promise.all(waiters);
		expect(leases.every((lease) => lease.wallet.address === w1.address)).toBe(true);
		for (const lease of [...leases, free, onW2]) lease.release();
	});
});
