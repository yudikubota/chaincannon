import { describe, expect, it, vi } from "vitest";
import { InvalidTransactionError } from "../../src/error-classes.js";
import type { ConfirmationTrackerOptions } from "../../src/interfaces/confirmation-tracker.js";
import { createConfirmationTrackerFake } from "../support/fake-pipeline.js";
import { flush, lifecycleFixture } from "./lifecycle-fixture.js";

describe("confirmation tracker diagnostic routing", () => {
	it.each(["throw", "reject"])("contains diagnostic observers that %s", async (mode) => {
		let trackerOptions: ConfirmationTrackerOptions | undefined;
		const observer = vi.fn();
		const f = lifecycleFixture({
			components: {
				tracker: (options) => {
					trackerOptions = options;
					return createConfirmationTrackerFake({ start: () => {}, stop: async () => {} });
				},
			},
		});
		const error = new InvalidTransactionError({ field: "observation", reason: "invalid" });
		f.cannon.on("diagnostic", observer);
		f.cannon.on("diagnostic", () => {
			if (mode === "throw") throw error;
			return Promise.reject(error);
		});
		await f.cannon.init();
		await trackerOptions?.onDiagnostic?.({ operationId: "tracked-op", error });
		await flush();
		expect(f.diagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				component: "confirmation-tracker",
				operationId: "tracked-op",
				cause: {
					name: "ComponentFailure",
					message: "Component operation failed",
					code: "INVALID_TRANSACTION:observation:invalid",
				},
			}),
		);
		expect(observer).toHaveBeenCalledOnce();
		expect(f.cannon.state).toBe("open");
		await f.cannon.close();
	});
});
