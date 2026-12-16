import { vi } from "vitest";
import type { AdvancedChainCannonConfig } from "../../src/advanced-config.js";
import { DefaultAdmissionController } from "../../src/defaults/admission-controller.js";
import type { SubmissionRef } from "../../src/lifecycle-types.js";
import { FakeContractError } from "../support/fake-errors.js";
import type { LifecycleFixture } from "./lifecycle-fixture.js";
import { deferred, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

export const BOUNDARIES = [
	"factory",
	"quote",
	"gate",
	"reserve",
	"prepare",
	"checkpoint",
	"commit",
	"evidence",
	"broadcast",
] as const;
export type Boundary = (typeof BOUNDARIES)[number];

export interface BoundaryFixture extends LifecycleFixture {
	paused: ReturnType<typeof deferred<void>>;
	reached: ReturnType<typeof deferred<void>>;
	sending: Promise<SubmissionRef>;
	outcome: Promise<
		| { readonly kind: "submitted"; readonly ref: SubmissionRef }
		| { readonly kind: "failed"; readonly error: unknown }
	>;
}

export function boundaryFixture(boundary: Boundary): BoundaryFixture {
	const paused = deferred<void>();
	const reached = deferred<void>();
	async function block(): Promise<void> {
		reached.resolve();
		await paused.promise;
	}
	const config: Partial<AdvancedChainCannonConfig> = {
		controlHooks: boundary === "checkpoint" ? [{ beforeBroadcast: block }] : [],
		components:
			boundary === "gate"
				? {
						admission: (options) => {
							const controller = new DefaultAdmissionController(options);
							const ordinary = controller.enterWallet.bind(controller);
							vi.spyOn(controller, "enterWallet").mockImplementationOnce(async (input) => {
								await block();
								return ordinary(input);
							});
							return controller;
						},
					}
				: {},
	};
	const fixture = lifecycleFixture(config);
	if (boundary === "commit") vi.mocked(fixture.ledger.commit).mockImplementationOnce(block);
	if (boundary === "evidence")
		vi.mocked(fixture.ledger.recordBroadcastResult).mockImplementationOnce(block);
	if (boundary === "quote") {
		const ordinary = vi.mocked(fixture.preparer.quote).getMockImplementation();
		vi.mocked(fixture.preparer.quote).mockImplementationOnce(async (input) => {
			const result = ordinary?.(input);
			await block();
			if (!result) throw new FakeContractError("quote");
			return result;
		});
	}
	if (boundary === "reserve") {
		const ordinary = vi.mocked(fixture.ledger.reserve).getMockImplementation();
		vi.mocked(fixture.ledger.reserve).mockImplementationOnce(async (input) => {
			const result = ordinary?.(input);
			await block();
			if (!result) throw new FakeContractError("reserve");
			return result;
		});
	}
	if (boundary === "prepare") {
		const ordinary = vi.mocked(fixture.preparer.prepare).getMockImplementation();
		vi.mocked(fixture.preparer.prepare).mockImplementationOnce(async (input) => {
			const result = ordinary?.(input);
			await block();
			if (!result) throw new FakeContractError("prepare");
			return result;
		});
	}
	if (boundary === "broadcast")
		vi.mocked(fixture.broadcaster.broadcast).mockImplementationOnce(async (input) => {
			const result = await fixture.accepted(input);
			await block();
			return result;
		});
	const sending = fixture.cannon.submitFactory({
		operationId: "boundary",
		runId: "close-test",
		factory: async () => {
			if (boundary === "factory") await block();
			return REQUEST;
		},
	});
	const outcome = sending.then(
		(ref) => ({ kind: "submitted", ref }) as const,
		(error: unknown) => ({ kind: "failed", error }) as const,
	);
	return { ...fixture, paused, reached, sending, outcome };
}
