import { randomUUID } from "node:crypto";
import { isAddress } from "viem";
import { cancellationError, raceCancellation } from "../defaults/cancellation-utils.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
	SubmissionFailedError,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "../error-classes.js";
import { ConfigurationError } from "../error-config.js";
import type {
	CloseContext,
	FundingDecision,
	FundingRequest,
} from "../interfaces/lifecycle-hooks.js";
import type { AutoFundOptions, ChainCannonPlugin, PluginContext } from "../interfaces/plugin.js";
import type { FinalReceiptEvent } from "../lifecycle-events.js";
import type { SubmissionRef } from "../lifecycle-types.js";
import { fundingControl } from "./auto-fund-control.js";

interface FundingJob {
	readonly operationId: string;
	readonly promise: Promise<FundingDecision>;
	ref?: SubmissionRef;
	decision?: FundingDecision;
	terminal?: FinalReceiptEvent;
	dispose?: () => void;
}

class AutoFunding {
	private readonly jobs = new Map<string, FundingJob>();
	private readonly keysByOperation = new Map<string, string>();
	private readonly pending = new Set<Promise<FundingDecision>>();
	private readonly shutdown = new AbortController();
	private readonly unregister: readonly (() => void)[];
	private readonly destinations?: ReadonlySet<string>;
	private closing = false;
	private cleanupPromise?: Promise<void>;

	constructor(
		private readonly context: PluginContext,
		private readonly options: AutoFundOptions,
	) {
		this.destinations =
			options.destinations && new Set(options.destinations.map((value) => value.toLowerCase()));
		this.unregister = [
			context.registerControlHooks({ onFundingRequired: (input) => this.fund(input) }),
			context.observe("confirmed", (event) => this.settle(event)),
			context.observe("reverted", (event) => this.settle(event)),
		];
	}

	cleanup(context: CloseContext): Promise<void> {
		if (this.cleanupPromise) return this.cleanupPromise;
		this.closing = true;
		for (const unregister of this.unregister) unregister();
		this.cleanupPromise = this.finishCleanup(context);
		return this.cleanupPromise;
	}

	private async finishCleanup(context: CloseContext): Promise<void> {
		if (context.mode === "cancel") this.abort();
		try {
			await raceCancellation({
				task: Promise.allSettled([...this.pending]),
				signal: context.control.signal,
				stage: "tracking",
			});
		} finally {
			this.abort();
			for (const job of this.jobs.values()) job.dispose?.();
			this.pending.clear();
			this.jobs.clear();
			this.keysByOperation.clear();
		}
	}

	private abort(): void {
		this.shutdown.abort(new OperationCancelledError({ stage: "tracking", reason: "shutdown" }));
	}

	private fund(input: FundingRequest): Promise<FundingDecision> {
		if (this.closing) return Promise.resolve({ kind: "reject", reason: "autoFund is closing" });
		if (input.control.signal.aborted)
			return Promise.reject(cancellationError(input.control.signal, "preparation"));
		if (this.destinations && !this.destinations.has(input.wallet.address.toLowerCase()))
			return Promise.resolve({ kind: "reject", reason: "Destination is not enabled for autoFund" });
		if (input.requiredBalanceWei < 0n)
			return Promise.reject(
				new InvalidTransactionError({ field: "requiredBalanceWei", reason: "invalid" }),
			);
		const key = `${input.wallet.chainId}:${input.wallet.address.toLowerCase()}`;
		const job = this.jobs.get(key) ?? this.start(key, input);
		// The coordinator bounds caller waiting while observing this eventual maintenance outcome.
		return job.promise;
	}

	private start(key: string, input: FundingRequest): FundingJob {
		const operationId = `autoFund:${randomUUID()}`;
		const promise = Promise.resolve().then(() => this.execute(key, input));
		const job: FundingJob = { operationId, promise };
		this.jobs.set(key, job);
		this.keysByOperation.set(operationId, key);
		this.pending.add(promise);
		void promise.then(
			(decision) => this.complete(key, job, decision),
			() => {
				this.pending.delete(promise);
			},
		);
		return job;
	}

	private async execute(key: string, input: FundingRequest): Promise<FundingDecision> {
		const job = this.jobs.get(key);
		if (!job) return { kind: "reject", reason: "Funding was closed before submission" };
		const linked = fundingControl(input.control, this.shutdown.signal);
		job.dispose = linked.dispose;
		try {
			if (linked.control.signal.aborted)
				return { kind: "reject", reason: "Funding was cancelled before submission" };
			job.ref = await this.context.submitMaintenance({
				operationId: job.operationId,
				request: { to: input.wallet.address, value: this.amount(input.requiredBalanceWei) },
				control: linked.control,
			});
			if (linked.control.signal.aborted) throw cancellationError(linked.control.signal, "tracking");
			const final = await raceCancellation({
				task: this.context.waitForConfirmation(job.ref, { signal: linked.control.signal }),
				signal: linked.control.signal,
				stage: "tracking",
			});
			return final.finality.receipt.status === 1
				? { kind: "funded", ref: final.ref }
				: { kind: "reject", reason: "Funding transaction reverted" };
		} catch (error) {
			return this.failure(error, job);
		} finally {
			linked.dispose();
		}
	}

	private failure(error: unknown, job: FundingJob): FundingDecision {
		if (error instanceof SubmissionUnknownError) {
			job.ref = error.ref;
			return { kind: "unknown", ref: error.ref };
		}
		if (error instanceof SubmissionFailedError || error instanceof TransactionRevertedError)
			return { kind: "reject", reason: "Funding transaction failed" };
		if (
			job.ref &&
			(error instanceof OperationCancelledError || error instanceof DeadlineExceededError)
		)
			return { kind: "unknown", ref: job.ref };
		throw error;
	}

	private amount(requiredBalanceWei: bigint): bigint {
		let amount = this.options.refundAmountWei;
		if (amount < this.options.minTopUpWei) amount = this.options.minTopUpWei;
		return amount < requiredBalanceWei ? requiredBalanceWei : amount;
	}

	private complete(key: string, job: FundingJob, decision: FundingDecision): void {
		this.pending.delete(job.promise);
		job.decision = decision;
		if (decision.kind !== "unknown" || job.terminal) this.remove(key, job);
	}

	private settle(event: FinalReceiptEvent): void {
		const key = this.keysByOperation.get(event.operationId);
		if (!key) return;
		const job = this.jobs.get(key);
		if (!job) return;
		job.terminal = event;
		if (job.decision) this.remove(key, job);
	}

	private remove(key: string, job: FundingJob): void {
		this.jobs.delete(key);
		this.keysByOperation.delete(job.operationId);
	}
}

/** Funding hooks are invoked after the coordinator's balance decision, with deadline-enforced controls. */
export const autoFund: ChainCannonPlugin<AutoFundOptions> = (context, options) => {
	if (!options) throw new ConfigurationError({ field: "autoFund.options", reason: "missing" });
	if (
		typeof options.refundAmountWei !== "bigint" ||
		options.refundAmountWei <= 0n ||
		typeof options.minTopUpWei !== "bigint" ||
		options.minTopUpWei < 0n
	)
		throw new ConfigurationError({ field: "autoFund.amounts", reason: "invalid" });
	if (
		options.destinations !== undefined &&
		(!Array.isArray(options.destinations) ||
			options.destinations.some((address) => typeof address !== "string" || !isAddress(address)))
	)
		throw new ConfigurationError({ field: "autoFund.destinations", reason: "invalid" });
	const funding = new AutoFunding(context, {
		...options,
		destinations: options.destinations && [...options.destinations],
	});
	return (close) => funding.cleanup(close);
};
