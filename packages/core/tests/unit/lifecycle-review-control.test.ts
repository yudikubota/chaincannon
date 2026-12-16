import { describe, expect, it, vi } from "vitest";
import { DefaultCancellationFactory } from "../../src/defaults/cancellation-factory.js";
import type { CancelledOperation } from "../../src/error-classes.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
} from "../../src/error-classes.js";
import { acquire, checkControl, deferred, guarded } from "../../src/lifecycle/async-control.js";
import { FakeClock } from "../support/fake-clock.js";
import { flush } from "./lifecycle-fixture.js";

const stages: readonly CancelledOperation["stage"][] = [
	"initialization",
	"admission",
	"preparation",
	"signing",
	"checkpoint",
	"broadcast",
	"tracking",
];

describe("lifecycle operation controls", () => {
	it.each(stages)("reports the actual %s stage for deadline expiry", async (stage) => {
		const clock = new FakeClock();
		const scope = new DefaultCancellationFactory({ clock }).create({ deadlineMs: 10 });
		const work = deferred<void>();
		const pending = guarded(work.promise, scope.control, stage);
		const assertion = expect(pending).rejects.toMatchObject({
			name: "DeadlineExceededError",
			details: { stage, deadlineMs: 10 },
		});
		clock.advance(10);
		await assertion;
		work.resolve();
		expect(clock.pendingSleeps()).toBe(0);
	});

	it.each(stages)(
		"preserves shutdown and operation ID while correcting the %s stage",
		async (stage) => {
			const controller = new AbortController();
			controller.abort(
				new OperationCancelledError({
					operationId: "operation",
					stage: "preparation",
					reason: "shutdown",
				}),
			);
			await expect(
				guarded(
					Promise.resolve(),
					{
						signal: controller.signal,
						deadlineMs: 100,
					},
					stage,
				),
			).rejects.toMatchObject({
				name: "OperationCancelledError",
				details: { operationId: "operation", stage, reason: "shutdown" },
			});
		},
	);

	it("checks the numeric deadline before cancellation timer delivery", () => {
		const clock = new FakeClock();
		const control = { signal: new AbortController().signal, deadlineMs: 10 };
		clock.advance(10);
		expect(() => checkControl(clock, control, "signing")).toThrow(DeadlineExceededError);
		try {
			checkControl(clock, control, "signing");
		} catch (error) {
			expect(error).toMatchObject({ details: { stage: "signing", deadlineMs: 10 } });
		}
	});

	it("removes the abort listener when work finishes", async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		await guarded(Promise.resolve(7), { signal: controller.signal, deadlineMs: 10 }, "tracking");
		expect(remove).toHaveBeenCalledOnce();
		controller.abort();
		expect(remove).toHaveBeenCalledOnce();
	});

	it("releases an acquisition arriving after cancellation exactly once", async () => {
		const controller = new AbortController();
		const work = deferred<{ id: string }>();
		const release = vi.fn(async () => {});
		const pending = acquire({
			work: work.promise,
			control: { signal: controller.signal, deadlineMs: 100 },
			stage: "admission",
			release,
			report: vi.fn(),
		});
		const assertion = expect(pending).rejects.toMatchObject({
			details: { stage: "admission", reason: "caller" },
		});
		controller.abort();
		await assertion;
		work.resolve({ id: "lease" });
		await flush();
		expect(release).toHaveBeenCalledExactlyOnceWith({ id: "lease" });
	});

	it("contains both late cleanup rejection and a throwing diagnostic", async () => {
		const controller = new AbortController();
		const work = deferred<string>();
		const failure = new InvalidTransactionError({
			field: "lease",
			reason: "invalid",
			cause: { name: "ReleaseError", message: "safe" },
		});
		const report = vi.fn(() => {
			throw failure;
		});
		const pending = acquire({
			work: work.promise,
			control: { signal: controller.signal, deadlineMs: 100 },
			release: async () => {
				throw failure;
			},
			report,
		});
		const assertion = expect(pending).rejects.toBeInstanceOf(OperationCancelledError);
		controller.abort();
		await assertion;
		work.resolve("lease");
		await flush();
		expect(report).toHaveBeenCalledExactlyOnceWith(failure);
	});
});
