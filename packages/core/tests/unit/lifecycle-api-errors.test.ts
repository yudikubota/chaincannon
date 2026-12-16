import { describe, expect, it, vi } from "vitest";
import {
	ConfigurationError,
	InvalidTransactionError,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "../../src/error-classes.js";
import { AdvancedChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { ChainCannon } from "../../src/lifecycle/chaincannon.js";
import type { SubmissionRef } from "../../src/lifecycle-types.js";
import { deferred, flush, lifecycleFixture, REQUEST } from "./lifecycle-fixture.js";

describe("public submission errors", () => {
	it("keeps typed preparation cause identity but stores sanitized failure data", async () => {
		const f = lifecycleFixture();
		const original = new InvalidTransactionError({ field: "custom.signer", reason: "invalid" });
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(original);
		const failure = await f.cannon
			.send(REQUEST, { operationId: "typed-cause" })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionFailedError);
		expect((failure as SubmissionFailedError).cause).toBe(original);
		expect(f.cannon.getOperation("typed-cause")?.phase).toBe("failed-before-broadcast");
		await f.cannon.close();
	});

	it("retains the first typed cause through delayed nonce cleanup", async () => {
		const f = lifecycleFixture({ replacement: { repairIntervalMs: 5 } });
		const original = new InvalidTransactionError({ field: "custom.signer", reason: "invalid" });
		vi.mocked(f.preparer.prepare).mockRejectedValueOnce(original);
		vi.mocked(f.ledger.releaseUnbroadcast).mockRejectedValueOnce(
			new InvalidTransactionError({ field: "release", reason: "invalid" }),
		);
		const failure = await f.cannon.send(REQUEST).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionFailedError);
		expect((failure as SubmissionFailedError).cause).toBe(original);
		f.clock.advance(5);
		await flush();
		await f.cannon.close();
	});

	it("keeps a custom failure for the caller while sanitizing its notification", async () => {
		const f = lifecycleFixture();
		const original = new Error("custom-hook-private-detail");
		const observed: unknown[] = [];
		f.cannon.on("submissionFailed", (event) => {
			observed.push(event.failure);
		});
		vi.mocked(f.preparer.quote).mockRejectedValueOnce(original);
		const failure = await f.cannon.send(REQUEST).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionFailedError);
		expect((failure as SubmissionFailedError).cause).toBe(original);
		await flush();
		expect(JSON.stringify(observed)).not.toContain("custom-hook-private-detail");
		await f.cannon.close();
	});

	it("turns an unexpected post-submission wait failure into unknown with the ref", async () => {
		const f = lifecycleFixture();
		class BrokenWait extends AdvancedChainCannon {
			override async waitForConfirmation(ref: SubmissionRef): Promise<never> {
				void ref;
				throw new InvalidTransactionError({ field: "tracker", reason: "invalid" });
			}
		}
		const cannon = new BrokenWait(f.config);
		const failure = await cannon.sendAndWait(REQUEST).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionUnknownError);
		expect((failure as SubmissionUnknownError).reason).toBe("tracking-error");
		expect((failure as SubmissionUnknownError).ref.hashes).toHaveLength(1);
		await cannon.close({ mode: "cancel" });
	});

	it("does not label an accepted ref as not-submitted when a wait fails", async () => {
		const f = lifecycleFixture();
		class FalseFailedWait extends AdvancedChainCannon {
			override async waitForConfirmation(): Promise<never> {
				throw new SubmissionFailedError({
					operationId: "unexpected",
					outcome: "not-submitted",
					stage: "preparation",
					category: "state",
					message: "Unexpected wait failure",
				});
			}
		}
		const cannon = new FalseFailedWait(f.config);
		const failure = await cannon.sendAndWait(REQUEST).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SubmissionUnknownError);
		expect((failure as SubmissionUnknownError).ref.hashes).toHaveLength(1);
		await cannon.close({ mode: "cancel" });
	});

	it("wraps closed-instance and invalid send options as not-submitted", async () => {
		const f = lifecycleFixture();
		const cannon = new ChainCannon({
			chainId: f.config.chainId,
			wallets: f.config.wallets,
			rpcEndpoints: f.config.rpcEndpoints,
		});
		const invalid = await cannon
			.send(REQUEST, { admissionTimeoutMs: 0 })
			.catch((error: unknown) => error);
		expect(invalid).toBeInstanceOf(SubmissionFailedError);
		expect((invalid as SubmissionFailedError).cause).toBeInstanceOf(ConfigurationError);
		await cannon.close({ mode: "cancel" });
		await expect(cannon.send(REQUEST)).rejects.toBeInstanceOf(SubmissionFailedError);
	});

	it("rejects invalid wait options before any send can expose a nonce", async () => {
		const f = lifecycleFixture();
		const cannon = new ChainCannon({
			chainId: f.config.chainId,
			wallets: f.config.wallets,
			rpcEndpoints: f.config.rpcEndpoints,
		});
		const failed = await cannon
			.sendAndWait(REQUEST, { waitTimeoutMs: 0 })
			.catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(SubmissionFailedError);
		expect((failed as SubmissionFailedError).cause).toBeInstanceOf(ConfigurationError);
		expect(f.ledger.reserve).not.toHaveBeenCalled();
		await expect(
			cannon.waitForConfirmation({} as SubmissionRef, { timeoutMs: 0 }),
		).rejects.toBeInstanceOf(ConfigurationError);
		await cannon.close();
	});

	it("keeps advanced protected hooks and factory submission", async () => {
		const f = lifecycleFixture();
		const submitted = deferred<void>();
		class Hooked extends AdvancedChainCannon {
			protected override onTxSubmitted(): void {
				submitted.resolve();
			}
		}
		const cannon = new Hooked(f.config);
		const ref = await cannon.submitFactory({ runId: "run", factory: () => REQUEST });
		await submitted.promise;
		expect(ref.hashes).toHaveLength(1);
		await cannon.close({ mode: "cancel" });
	});
});
