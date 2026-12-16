import { describe, expect, it, vi } from "vitest";
import type { BeforeSignInput } from "../../src/interfaces/lifecycle-hooks.js";
import { lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("control hook snapshots", () => {
	it("passes an immutable recovery checkpoint without exposing mutable signing objects", async () => {
		const f = lifecycleFixture({
			controlHooks: [
				{
					beforeBroadcast: async ({ record }) => {
						expect(Object.isFrozen(record)).toBe(true);
						expect(Object.isFrozen(record.intent)).toBe(true);
						expect(Object.isFrozen(record.attempts[0].transaction)).toBe(true);
						expect(Reflect.set(record.intent, "nonce", 99)).toBe(false);
					},
				},
			],
		});
		const ref = await f.cannon.send(REQUEST);
		expect(ref.nonce).toBe(0);
		expect(vi.mocked(f.broadcaster.broadcast).mock.calls[0][0].attempt.transaction.nonce).toBe(0);
		await f.cannon.close({ mode: "cancel" });
	});
	it("retains prototype methods and their receiver while ignoring later method replacement", async () => {
		class Hooks {
			readonly value = 123n;
			async beforeSign(input: BeforeSignInput) {
				return { ...input.request, value: this.value };
			}
		}
		const hooks = new Hooks();
		const f = lifecycleFixture({ controlHooks: [hooks] });
		hooks.beforeSign = vi.fn(async (input) => ({ ...input.request, value: 456n }));
		await f.cannon.send(REQUEST);
		expect(f.preparer.quote).toHaveBeenCalledWith(
			expect.objectContaining({ request: expect.objectContaining({ value: 123n }) }),
		);
		expect(hooks.beforeSign).not.toHaveBeenCalled();
		await f.cannon.close({ mode: "cancel" });
	});
});
