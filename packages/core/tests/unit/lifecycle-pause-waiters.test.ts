import { describe, expect, it } from "vitest";
import type { AdvancedChainCannonConfig } from "../../src/advanced-config.js";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import { DefaultCancellationFactory } from "../../src/defaults/cancellation-factory.js";
import { SystemClock } from "../../src/defaults/system-clock.js";
import { DeadlineExceededError } from "../../src/error-classes.js";
import type { CancellationFactory } from "../../src/interfaces/cancellation.js";
import { FakeContractError } from "../support/fake-errors.js";
import { TEST_ADDRESS } from "../support/reliability-fixtures.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

/** Scopes abort `lagMs` after their reported deadline, so the admission controller's timer wins. */
function laggingCancellation(clock: SystemClock, lagMs: number): CancellationFactory {
	const inner = new DefaultCancellationFactory({ clock });
	return {
		create: (options) => {
			const scope = inner.create({ ...options, deadlineMs: options.deadlineMs + lagMs });
			return {
				control: { signal: scope.control.signal, deadlineMs: options.deadlineMs },
				cancel: (reason) => scope.cancel(reason),
				dispose: () => scope.dispose(),
			};
		},
	};
}

async function pausedSendFailure(overrides: Partial<AdvancedChainCannonConfig>) {
	let admission: DefaultAdmissionController | undefined;
	const f = lifecycleFixture({
		...overrides,
		components: {
			admission: (options) => {
				admission = new DefaultAdmissionController(options);
				return admission;
			},
		},
	});
	await f.cannon.init();
	if (!admission) throw new FakeContractError("admission not created");
	const wallet = { chainId: 1, address: TEST_ADDRESS };
	admission.pause({ wallet, operationId: "funding", leaseId: "lease", reason: "funding" });
	const failure = await f.cannon
		.send(REQUEST, { wallet: TEST_ADDRESS, admissionTimeoutMs: 20 })
		.catch((error: unknown) => error);
	await f.cannon.close({ mode: "cancel" });
	return failure;
}

describe("admission timeout behind a pause", () => {
	it("reports category deadline with the pause reason when the controller fires first", async () => {
		const clock = new SystemClock();
		const failure = await pausedSendFailure({
			clock,
			cancellation: laggingCancellation(clock, 15),
		});
		expect(failure).toMatchObject({ outcome: "not-submitted", category: "deadline" });
		const cause = (failure as { cause?: unknown }).cause;
		expect(cause).toBeInstanceOf(DeadlineExceededError);
		expect(cause).toMatchObject({ details: { stage: "admission", pausedReason: "funding" } });
	});

	it("reports category deadline when the lifecycle scope fires first", async () => {
		const failure = await pausedSendFailure({ clock: new SystemClock() });
		expect(failure).toMatchObject({ outcome: "not-submitted", category: "deadline" });
	});
});

describe("close while sends wait behind a pause", () => {
	it.each(["drain", "cancel"] as const)(
		"fails queued sends with shutdown in %s mode",
		async (mode) => {
			let admission: DefaultAdmissionController | undefined;
			const f = lifecycleFixture({
				components: {
					admission: (options) => {
						admission = new DefaultAdmissionController(options);
						return admission;
					},
				},
			});
			await f.cannon.init();
			if (!admission) throw new FakeContractError("admission not created");
			const wallet = { chainId: 1, address: TEST_ADDRESS };
			admission.pause({ wallet, operationId: "stuck", leaseId: "lease", reason: "quarantine" });
			const queued = ["a", "b", "c"].map((id) =>
				f.cannon.send(REQUEST, { operationId: id }).catch((error: unknown) => error),
			);
			await flush();
			expect(admission.stats().queued).toBe(3);
			const result = await f.cannon.close({ mode });
			for (const failure of await Promise.all(queued))
				expect(failure).toMatchObject({ outcome: "not-submitted", category: "shutdown" });
			expect(result.complete).toBe(true);
			expect(admission.stats()).toMatchObject({ queued: 0, active: 0, tracked: 0 });
			expect(f.broadcaster.broadcast).not.toHaveBeenCalled();
		},
	);
});
