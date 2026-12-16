import { describe, expect, it, vi } from "vitest";
import { ReplacementLimitError } from "../../src/error-classes.js";
import type { DiagnosticEvent } from "../../src/lifecycle-events.js";
import { flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("replacement limit diagnostics", () => {
	it("reports count exhaustion separately for each operation", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 0 },
		});
		const first = await f.cannon.send(REQUEST);
		const second = await f.cannon.send(REQUEST);
		await flush();
		f.clock.advance(5);
		await flush();
		expect(
			vi
				.mocked(f.diagnostic)
				.mock.calls.map(([event]) => event.operationId)
				.sort(),
		).toEqual([first.operationId, second.operationId].sort());
		await f.cannon.close({ mode: "cancel" });
	});

	it("reports a configured count cap once while continuing same-attempt repair", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 0 },
		});
		const events: DiagnosticEvent[] = [];
		f.cannon.on("diagnostic", (event) => {
			events.push(event);
		});
		const ref = await f.cannon.send(REQUEST);
		await flush();
		for (let tick = 0; tick < 3; tick++) {
			f.clock.advance(5);
			await flush();
		}
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			component: "replacement",
			operationId: ref.operationId,
			reason: "replacement-limit",
			cause: { name: "ComponentFailure", message: "Component operation failed" },
		});
		expect(f.diagnostic).toHaveBeenCalledExactlyOnceWith(events[0]);
		expect(f.preparer.prepareReplacement).not.toHaveBeenCalled();
		expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(4);
		expect(f.cannon.getOperation(ref.operationId)?.attempts).toHaveLength(1);
		await f.cannon.close({ mode: "cancel" });
	});

	it.each(["quote", "prepareReplacement"] as const)(
		"reports an absolute fee cap from %s once without failing the operation",
		async (method) => {
			const f = lifecycleFixture({
				replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
			});
			const ref = await f.cannon.send(REQUEST);
			await flush();
			vi.mocked(f.preparer[method]).mockRejectedValue(
				new ReplacementLimitError({ operationId: ref.operationId, reason: "absolute-cap" }),
			);
			for (let tick = 0; tick < 3; tick++) {
				f.clock.advance(5);
				await flush();
			}
			expect(f.diagnostic).toHaveBeenCalledOnce();
			expect(f.diagnostic).toHaveBeenCalledWith(
				expect.objectContaining({ operationId: ref.operationId, reason: "absolute-cap" }),
			);
			expect(f.broadcaster.broadcast).toHaveBeenCalledTimes(4);
			expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("broadcast");
			await f.confirm(ref.operationId);
			expect(f.cannon.getOperation(ref.operationId)?.phase).toBe("final");
			await f.cannon.close();
		},
	);

	it("retains at most one diagnostic per reason for each operation", async () => {
		const f = lifecycleFixture({
			replacement: { afterMs: 5, repairIntervalMs: 5, maxReplacements: 2 },
		});
		const ref = await f.cannon.send(REQUEST);
		await flush();
		const replacement = vi.mocked(f.preparer.prepareReplacement);
		replacement.mockRejectedValueOnce(
			new ReplacementLimitError({ operationId: ref.operationId, reason: "absolute-cap" }),
		);
		replacement.mockRejectedValue(
			new ReplacementLimitError({ operationId: ref.operationId, reason: "policy" }),
		);
		for (let tick = 0; tick < 4; tick++) {
			f.clock.advance(5);
			await flush();
		}
		expect(f.diagnostic).toHaveBeenCalledTimes(2);
		expect(vi.mocked(f.diagnostic).mock.calls.map(([event]) => event.reason)).toEqual([
			"absolute-cap",
			"replacement-limit",
		]);
		await f.cannon.close({ mode: "cancel" });
	});
});
