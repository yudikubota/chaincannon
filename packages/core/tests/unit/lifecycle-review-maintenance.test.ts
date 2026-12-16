import { describe, expect, it, vi } from "vitest";
import { DefaultCancellationFactory } from "../../src/defaults/cancellation-factory.js";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import { InvalidTransactionError } from "../../src/error-classes.js";
import type { CancellationFactory } from "../../src/interfaces/cancellation.js";
import type { TransactionStore } from "../../src/interfaces/transaction-store.js";
import { createCancellationFactoryFake } from "../support/fake-pipeline.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("reviewed lifecycle maintenance resilience", () => {
	it.each(["prune", "operation-get", "scope-factory"] as const)(
		"continues repairing other operations and retries after one %s failure",
		async (failure) => {
			let store: TransactionStore | undefined;
			let delegate: CancellationFactory | undefined;
			const cancellation = createCancellationFactoryFake({
				create: (input) => {
					if (!delegate)
						throw new InvalidTransactionError({ field: "fixture.cancellation", reason: "missing" });
					return delegate.create(input);
				},
			});
			const f = lifecycleFixture({
				maxInFlight: 2,
				replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 0 },
				cancellation,
				components: {
					transactionStore: (options) => {
						store = new InMemoryTransactionStore(options);
						return store;
					},
				},
			});
			delegate = new DefaultCancellationFactory({ clock: f.clock });
			await f.cannon.send(REQUEST, { operationId: "first-maintenance" });
			await f.cannon.send(REQUEST, { operationId: "second-maintenance" });
			await flush();
			if (!store) throw new InvalidTransactionError({ field: "fixture.store", reason: "missing" });
			const error = new InvalidTransactionError({
				field: `maintenance.${failure}`,
				reason: "invalid",
			});
			if (failure === "prune")
				vi.spyOn(store, "prune").mockImplementationOnce(() => {
					throw error;
				});
			if (failure === "operation-get")
				vi.spyOn(store, "get").mockImplementationOnce(() => {
					throw error;
				});
			if (failure === "scope-factory")
				vi.mocked(cancellation.create).mockImplementationOnce(() => {
					throw error;
				});
			f.clock.advance(5);
			await flush();
			f.clock.advance(5);
			await flush();
			const calls = vi.mocked(f.broadcaster.broadcast).mock.calls;
			expect(
				calls.filter(([input]) => input.ref.operationId === "first-maintenance").length,
			).toBeGreaterThan(1);
			expect(
				calls.filter(([input]) => input.ref.operationId === "second-maintenance").length,
			).toBeGreaterThan(1);
			expect(f.diagnostic).toHaveBeenCalled();
			await f.cannon.close({ mode: "cancel" });
		},
	);
});
