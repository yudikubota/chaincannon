import { describe, expect, it, vi } from "vitest";
import type { AdvancedIncludedEvent } from "../../src/advanced-lifecycle-events.js";
import { InMemoryTransactionStore } from "../../src/defaults/transaction-store.js";
import { ChainCannon, ConfigurationError } from "../../src/index.js";
import { AdvancedChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { PublicObservers, publicEvent, publicLogEntry } from "../../src/lifecycle/public-events.js";
import { clockTimeAnchor, publicInclusion, publicQuote } from "../../src/lifecycle/public-time.js";
import { FakeClock } from "../support/fake-clock.js";
import { fixtureQuote } from "../support/reliability-fixtures.js";
import { finality, flush, inclusion, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

function publicConfig() {
	const f = lifecycleFixture();
	return {
		chainId: f.config.chainId,
		wallets: f.config.wallets,
		rpcEndpoints: f.config.rpcEndpoints,
	};
}

describe("public configuration and metadata", () => {
	it.each(["clock", "cancellation", "components"])(
		"rejects advanced %s on the root constructor",
		(field) => {
			expect(() => new ChainCannon({ ...publicConfig(), [field]: undefined })).toThrow(
				ConfigurationError,
			);
		},
	);

	it("records operation timing from the wall clock while durations ignore wall-clock jumps", async () => {
		const f = lifecycleFixture();
		f.clock.advance(100);
		const epoch = f.clock.epochMs();
		const ref = await f.cannon.submitFactory({ runId: "run-epoch", factory: () => REQUEST });
		const initial = f.cannon.getOperation(ref.operationId)!;
		expect(initial.createdAtEpochMs).toBe(epoch);
		expect(initial.attempts[0].createdAtEpochMs).toBe(epoch);
		expect(initial.timing.acceptedAtEpochMs).toBe(epoch);
		expect(initial).not.toHaveProperty("createdAtMs");
		vi.spyOn(f.clock, "epochMs").mockReturnValue(epoch + 900_000);
		f.clock.advance(25);
		await f.observe({
			kind: "final",
			operationId: ref.operationId,
			expectedRevision: f.tracking(ref.operationId).revision,
			hash: ref.hashes[0],
			evidence: finality(ref.hashes[0], f.clock.now()),
		});
		const result = await f.cannon.waitForConfirmation(ref);
		const current = f.cannon.getOperation(ref.operationId)!;
		expect(current.updatedAtEpochMs).toBe(epoch + 900_000);
		expect(current.timing.finalizedAtEpochMs).toBe(epoch + 900_000);
		expect(current.timing.acceptedAtEpochMs).toBe(epoch);
		expect(result.finality.observedAtEpochMs).toBe(epoch + 25);
		expect(result.finality).not.toHaveProperty("observedAtMs");
		expect(result.latency?.endToEndLatencyMs).toBe(25);
		expect(current.runId).toBe("run-epoch");
		expect(publicLogEntry(current)).not.toHaveProperty("runId");
		await f.cannon.close();
	});

	it("takes epoch metadata from the runtime clock even when the store clock differs", async () => {
		const storeClock = new FakeClock();
		storeClock.advance(5_000_000);
		const f = lifecycleFixture({
			components: {
				transactionStore: (options) =>
					new InMemoryTransactionStore({ ...options, clock: storeClock }),
			},
		});
		f.clock.advance(100);
		const epoch = f.clock.epochMs();
		const ref = await f.cannon.send(REQUEST);
		const entry = f.cannon.getOperation(ref.operationId)!;
		expect(entry.firstBroadcastAtEpochMs).toBe(epoch);
		expect(entry.timing.firstBroadcastAtEpochMs).toBe(epoch);
		expect(entry.timing.acceptedAtEpochMs).toBe(epoch);
		expect(entry.updatedAtEpochMs).toBe(epoch);
		expect(entry.attempts[0].createdAtEpochMs).toBe(epoch);
		await f.cannon.close({ mode: "cancel" });
	});

	it("exposes epoch attempts in checkpoints and close manifests", async () => {
		const checkpoint = vi.fn(
			async (_input: import("../../src/index.js").BroadcastCheckpoint) => {},
		);
		const f = lifecycleFixture({ controlHooks: [{ beforeBroadcast: checkpoint }] });
		const ref = await f.cannon.send(REQUEST);
		const saved = checkpoint.mock.calls[0][0].record;
		expect(saved.attempts[0].createdAtEpochMs).toBe(f.clock.epochMs());
		expect(saved.attempts[0]).not.toHaveProperty("createdAtMs");
		const closed = await f.cannon.close({ mode: "cancel" });
		expect(closed.unresolved[0].ref).toEqual(ref);
		expect(closed.unresolved[0].attempts).toEqual(saved.attempts);
	});

	it("keeps root observers and plugin observers free of run IDs", async () => {
		const f = lifecycleFixture();
		const advanced = vi.fn();
		const root = vi.fn();
		const plugin = vi.fn();
		const publicObservers = new PublicObservers(f.cannon);
		publicObservers.on("submitted", root);
		publicObservers.on("submitted", root);
		f.cannon.on("submitted", advanced);
		f.cannon.use((context) => context.observe("submitted", plugin));
		const ref = await f.cannon.submitFactory({ runId: "bench-only", factory: () => REQUEST });
		await flush();
		expect(advanced.mock.calls[0][0].runId).toBe("bench-only");
		expect(root).toHaveBeenCalledOnce();
		expect(root.mock.calls[0][0]).not.toHaveProperty("runId");
		expect(plugin.mock.calls[0][0]).not.toHaveProperty("runId");
		publicObservers.off("submitted", root);
		publicObservers.clear();
		await f.confirm(ref.operationId);
		await f.cannon.close();
	});

	it("strips run IDs from facade results and nested failure entries", async () => {
		const f = lifecycleFixture();
		const ref = await f.cannon.submitFactory({ runId: "advanced", factory: () => REQUEST });
		const entry = f.cannon.getOperation(ref.operationId)!;
		const get = vi.spyOn(AdvancedChainCannon.prototype, "getOperation").mockReturnValue(entry);
		const root = new ChainCannon(publicConfig());
		expect(root.getOperation(ref.operationId)).not.toHaveProperty("runId");
		get.mockRestore();
		const projected = publicEvent("dropped", {
			entry,
			failure: new (await import("../../src/error-classes.js")).SubmissionUnknownError({
				outcome: "unknown",
				ref,
				reason: "tracking-deadline",
			}),
		});
		expect(projected.entry).not.toHaveProperty("runId");
		expect(projected.failure.ref).toEqual(ref);
		await root.close();
		await f.cannon.close({ mode: "cancel" });
	});

	it("projects facade and plugin confirmation results without run IDs", async () => {
		const f = lifecycleFixture();
		let context: import("../../src/index.js").PluginContext | undefined;
		f.cannon.use((value) => {
			context = value;
			return undefined;
		});
		const ref = await f.cannon.submitFactory({ runId: "advanced", factory: () => REQUEST });
		await f.confirm(ref.operationId);
		const advanced = await f.cannon.waitForConfirmation(ref);
		expect(advanced.runId).toBe("advanced");
		const pluginResult = await context?.waitForConfirmation(ref);
		expect(pluginResult).not.toHaveProperty("runId");
		const waiting = vi
			.spyOn(AdvancedChainCannon.prototype, "waitForConfirmation")
			.mockResolvedValue(advanced);
		const sending = vi
			.spyOn(AdvancedChainCannon.prototype, "sendAndWait")
			.mockResolvedValue(advanced);
		const root = new ChainCannon(publicConfig());
		expect(await root.waitForConfirmation(ref)).not.toHaveProperty("runId");
		expect(await root.sendAndWait(REQUEST)).not.toHaveProperty("runId");
		waiting.mockRestore();
		sending.mockRestore();
		await root.close();
		await f.cannon.close();
	});

	it("anchors read-only receipt timestamps when the lookup begins", async () => {
		const f = lifecycleFixture();
		f.clock.advance(100);
		const epoch = f.clock.epochMs();
		const ref = {
			operationId: "external",
			chainId: 1,
			wallet: REQUEST.to,
			nonce: 5,
			hashes: ["0x123" as const],
		};
		const pending = f.cannon.waitForConfirmation(ref);
		await flush();
		const tracked = [...f.tracked.values()][0];
		vi.spyOn(f.clock, "epochMs").mockReturnValue(epoch + 900_000);
		f.clock.advance(10);
		await f.observe({
			kind: "final",
			operationId: tracked.ref.operationId,
			expectedRevision: tracked.revision,
			hash: "0x123",
			evidence: finality("0x123", f.clock.now()),
		});
		const result = await pending;
		expect(result.revision).toBeNull();
		expect(result.finality.observedAtEpochMs).toBe(epoch + 10);
		await f.cannon.close();
	});

	it("projects quote and inclusion copies without mutating component evidence", () => {
		const f = lifecycleFixture();
		const anchor = clockTimeAnchor(f.clock);
		const raw = inclusion("0x123", 12);
		const event: AdvancedIncludedEvent = {
			operationId: "op",
			revision: 1,
			ref: { operationId: "op", wallet: REQUEST.to, chainId: 1, nonce: 0, hashes: ["0x123"] },
			hash: "0x123",
			late: false,
			runId: "run",
			inclusion: publicInclusion({ evidence: raw, anchor }),
		};
		expect(publicEvent("included", event)).not.toHaveProperty("runId");
		expect(event.inclusion.observedAtEpochMs).toBe(anchor.epochMs + 12);
		expect(raw.observedAtMs).toBe(12);
		const quote = publicQuote({ quote: fixtureQuote().quote, anchor });
		expect(quote.quotedAtEpochMs).toBe(anchor.epochMs);
		expect(quote).not.toHaveProperty("quotedAtMs");
	});
});
