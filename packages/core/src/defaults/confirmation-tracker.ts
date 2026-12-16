import type { Hash } from "viem";
import type { OperationControl } from "../interfaces/cancellation.js";
import type {
	ConfirmationObservation,
	ConfirmationTracker,
	ConfirmationTrackerOptions,
	TrackOperation,
	UntrackOperation,
} from "../interfaces/confirmation-tracker.js";
import type { RpcBlock } from "../rpc-types.js";
import { scanBlocks } from "./confirmation-blocks.js";
import { finalizeFamilies } from "./confirmation-finality.js";
import { lookupFamily } from "./confirmation-lookup.js";
import { ConfirmationReader } from "./confirmation-read.js";
import {
	createFamily,
	type FamilyContext,
	observeExpiry,
	shouldFallback,
	type TrackedFamily,
	updateFamily,
} from "./confirmation-reconcile.js";

export const MISSED_RANGE_FAILURE_SWEEPS = 3;

export class DefaultConfirmationTracker implements ConfirmationTracker {
	private readonly families = new Map<string, TrackedFamily>();
	private readonly hashOwners = new Map<Hash, TrackedFamily>();
	private controller?: AbortController;
	private sleepController?: AbortController;
	private reader?: ConfirmationReader;
	private loopPromise?: Promise<void>;
	private stopped = false;
	private processedHeight?: number;
	private failedRangeSweeps = 0;
	private missedRangeActive = false;

	constructor(private readonly options: ConfirmationTrackerOptions) {}

	start(): void {
		if (this.loopPromise || this.stopped) return;
		this.controller = new AbortController();
		this.reader = new ConfirmationReader(this.options, this.controller.signal);
		this.loopPromise = this.run(this.controller.signal);
	}

	track(input: TrackOperation): void {
		const family = this.families.get(input.ref.operationId);
		if (family && input.revision < family.revision) return;
		for (const hash of family?.ref.hashes ?? []) {
			if (!input.ref.hashes.includes(hash)) this.hashOwners.delete(hash);
		}
		if (family) updateFamily(family, input, this.options.clock.now());
		const tracked = family ?? createFamily(input, this.options.clock.now());
		this.families.set(input.ref.operationId, tracked);
		for (const hash of input.ref.hashes) this.hashOwners.set(hash, tracked);
	}
	untrack(input: UntrackOperation): void {
		const family = this.families.get(input.operationId);
		if (!family) return;
		this.families.delete(input.operationId);
		for (const hash of family.ref.hashes) {
			if (this.hashOwners.get(hash) === family) this.hashOwners.delete(hash);
		}
		this.reader?.forgetHashes(family.ref.hashes);
	}
	stats(): { readonly families: number; readonly hashes: number; readonly pendingHashes: number } {
		return {
			families: this.families.size,
			hashes: this.hashOwners.size,
			pendingHashes: this.reader?.pendingHashCount ?? 0,
		};
	}
	async stop(input: OperationControl): Promise<void> {
		this.stopped = true;
		this.controller?.abort();
		this.reader?.abortAll();
		this.sleepController?.abort();
		if (!this.loopPromise) return;
		const deadline = new AbortController();
		const onAbort = () => deadline.abort();
		input.signal.addEventListener("abort", onAbort, { once: true });
		if (input.signal.aborted) deadline.abort();
		try {
			await Promise.race([
				this.loopPromise,
				this.options.clock
					.sleep({
						durationMs: Math.max(0, input.deadlineMs - this.options.clock.now()),
						signal: deadline.signal,
					})
					.catch(() => undefined),
			]);
		} finally {
			deadline.abort();
			input.signal.removeEventListener("abort", onAbort);
		}
	}
	private async run(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			await this.sweep();
			if (!signal.aborted) await this.pause(signal);
		}
	}

	private async pause(signal: AbortSignal): Promise<void> {
		const sleeper = new AbortController();
		this.sleepController = sleeper;
		const onStop = () => sleeper.abort();
		signal.addEventListener("abort", onStop, { once: true });
		try {
			await this.options.clock.sleep({ durationMs: this.nextDelayMs(), signal: sleeper.signal });
		} catch {
			// Stop interrupts the periodic pause.
		} finally {
			signal.removeEventListener("abort", onStop);
			this.sleepController = undefined;
		}
	}

	private nextDelayMs(): number {
		let delayMs = this.options.pollIntervalMs;
		const now = this.options.clock.now();
		for (const family of this.families.values()) {
			if (family.expired || family.finished || family.deadlineMs <= now) continue;
			delayMs = Math.min(delayMs, family.deadlineMs - now);
		}
		return delayMs;
	}

	private async sweep(): Promise<void> {
		const families = [...this.families.values()];
		const reader = this.reader;
		if (!reader || families.length === 0) return;
		const chainId = families[0]?.ref.chainId;
		if (chainId === undefined) return;
		const head = (await reader.block(chainId, "latest"))?.value ?? undefined;
		// Block scan + finality run beside the time-based fallbacks so neither delays the other.
		const [range, firstChecked] = await Promise.all([
			this.scanAndFinalize(chainId, head, families, reader),
			this.runFallbacks(families, head?.number, false),
		]);
		this.failedRangeSweeps = range.rangeFailed ? this.failedRangeSweeps + 1 : 0;
		const missedRange = range.missedRange || this.failedRangeSweeps >= MISSED_RANGE_FAILURE_SWEEPS;
		if (missedRange && !this.missedRangeActive) {
			for (const family of families) {
				if (!firstChecked.has(family)) family.nextFallbackAtMs = this.options.clock.now();
			}
		}
		this.missedRangeActive = missedRange;
		const checked = missedRange
			? new Set([...firstChecked, ...(await this.runFallbacks(families, head?.number, true))])
			: firstChecked;
		const due = await this.reconcileDue(families, head?.number, checked);
		await this.finalize(chainId, head, families, reader);
		for (const item of due)
			await this.reconcileSafely(item.family, () =>
				observeExpiry(this.context(item.family, item.revision)),
			);
	}

	private async scanAndFinalize(
		chainId: number,
		head: RpcBlock | undefined,
		families: readonly TrackedFamily[],
		reader: ConfirmationReader,
	): Promise<{ missedRange: boolean; rangeFailed: boolean }> {
		if (!head) return { missedRange: false, rangeFailed: true };
		const scan = await scanBlocks({
			chainId,
			headHeight: head.number,
			previousHeight: this.processedHeight,
			reader,
			owners: this.hashOwners,
			context: (family, revision) => this.context(family, revision),
			safely: (family, work) => this.reconcileSafely(family, work),
		});
		this.processedHeight = scan.processedHeight;
		await this.finalize(chainId, head, families, reader);
		return scan;
	}

	private async finalize(
		chainId: number,
		head: RpcBlock | undefined,
		families: readonly TrackedFamily[],
		reader: ConfirmationReader,
	): Promise<void> {
		if (!head) return;
		await finalizeFamilies({
			chainId,
			head,
			confirmations: this.options.confirmations,
			families,
			reader,
			context: (family, revision) => this.context(family, revision),
			safely: (family, work) => this.reconcileSafely(family, work),
		});
	}

	private async runFallbacks(
		families: readonly TrackedFamily[],
		headHeight: number | undefined,
		missedRange: boolean,
	): Promise<Set<TrackedFamily>> {
		const checked = new Set<TrackedFamily>();
		let next = 0;
		const worker = async () => {
			while (next < families.length && !this.controller?.signal.aborted) {
				const family = families[next++];
				if (!family) continue;
				if (!shouldFallback(family, headHeight, this.options.clock.now(), missedRange)) continue;
				const revision = family.revision;
				let completed = false;
				await this.reconcileSafely(family, async () => {
					await this.lookupFamily(family, headHeight);
					completed = true;
				});
				if (completed && family.revision === revision) checked.add(family);
			}
		};
		const count = Math.min(this.options.maxReadConcurrency, families.length);
		await Promise.all(Array.from({ length: count }, worker));
		return checked;
	}

	private async reconcileDue(
		families: readonly TrackedFamily[],
		headHeight?: number,
		checked: ReadonlySet<TrackedFamily> = new Set(),
	): Promise<Array<{ family: TrackedFamily; revision: number }>> {
		const due = families
			.filter(
				(family) =>
					!family.finished && !family.expired && this.options.clock.now() >= family.deadlineMs,
			)
			.map((family) => ({ family, revision: family.revision }));
		for (const item of due) {
			if (!checked.has(item.family))
				await this.reconcileSafely(item.family, () => this.lookupFamily(item.family, headHeight));
		}
		return due;
	}

	private async lookupFamily(family: TrackedFamily, headHeight?: number): Promise<void> {
		if (!this.reader) return;
		const context = this.context(family, family.revision);
		await lookupFamily(this.reader, context, headHeight, this.options.clock.now());
	}

	private context(family: TrackedFamily, revision: number): FamilyContext {
		const current = () =>
			this.families.get(family.ref.operationId) === family &&
			family.revision === revision &&
			!this.controller?.signal.aborted;
		return {
			family,
			revision,
			current,
			now: () => this.options.clock.now(),
			emit: async (observation: ConfirmationObservation) => {
				if (!current()) return false;
				await this.options.onObservation(observation);
				return current();
			},
		};
	}

	// Resolves false when the family was busy or untracked and the work was skipped.
	private async reconcileSafely(
		family: TrackedFamily,
		work: () => Promise<void>,
	): Promise<boolean> {
		if (family.busy || this.families.get(family.ref.operationId) !== family) return false;
		family.busy = true;
		try {
			await work();
		} catch (error) {
			void Promise.resolve()
				.then(() =>
					this.options.onDiagnostic?.({
						operationId: family.ref.operationId,
						error,
					}),
				)
				.catch(() => {});
		} finally {
			family.busy = false;
		}
		return true;
	}
}
