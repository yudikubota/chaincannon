import { validatePreparerOptions } from "../config-validation.js";
import {
	DeadlineExceededError,
	InvalidTransactionError,
	OperationCancelledError,
	QuoteExpiredError,
	SubmissionFailedError,
} from "../error-classes.js";
import { ReplacementLimitError } from "../error-state.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { GasPolicyDecision } from "../interfaces/gas-policy.js";
import type {
	PrepareInput,
	PrepareReplacementInput,
	QuoteInput,
	TransactionPreparer,
	TransactionPreparerOptions,
} from "../interfaces/transaction-preparer.js";
import {
	clockTimeAnchor,
	epochTime,
	publicQuote,
	type TimeAnchor,
} from "../lifecycle/public-time.js";
import type {
	InternalFeeQuote,
	InternalSignedAttempt,
	PreparedIntent,
	QuotedTransaction,
} from "../lifecycle-types.js";
import { FeeQuoteSource } from "./fee-quote-source.js";
import { GasEstimateCache } from "./gas-estimate-cache.js";
import { retryTransientRead } from "./transaction-preparer-control.js";
import { estimateGas } from "./transaction-preparer-estimate.js";
import {
	prepareReplacementAttempt,
	quoteReplacementFees,
} from "./transaction-preparer-replacement.js";
import { signAndValidate } from "./transaction-preparer-sign.js";
import { feeCap, sameOrHigher, withinAbsoluteCaps } from "./transaction-preparer-validation.js";

export class DefaultTransactionPreparer implements TransactionPreparer {
	private readonly fees: FeeQuoteSource;
	private readonly estimates: GasEstimateCache;
	private readonly quoteAnchors = new WeakMap<InternalFeeQuote, TimeAnchor>();
	private readonly issuedAnchors = new WeakMap<QuotedTransaction, TimeAnchor>();
	private readonly issued = new WeakMap<QuotedTransaction, number>();
	constructor(private readonly options: TransactionPreparerOptions) {
		validatePreparerOptions(options);
		this.fees = new FeeQuoteSource({
			clock: options.clock,
			rpc: options.rpc,
			ttlMs: options.feeQuoteTtlMs,
			fallbackPriorityFeePerGasWei: options.fallbackPriorityFeePerGasWei,
		});
		this.estimates = new GasEstimateCache(options.estimateCache);
	}
	/** Call after any underpriced response; the next quote fetches live fees. */
	invalidateFees(chainId: number): void {
		this.fees.invalidate(chainId);
	}
	async quote(input: QuoteInput): Promise<QuotedTransaction> {
		let forceRefresh = false;
		for (;;) {
			this.check(input.control, input.operationId);
			const generation = this.fees.generation(input.wallet.chainId);
			const refresh = forceRefresh;
			const market = await retryTransientRead(
				() => this.fees.quote(input.wallet, input.control, refresh),
				{ control: input.control, clock: this.options.clock, operationId: input.operationId },
			);
			forceRefresh = false;
			if (generation !== this.fees.generation(input.wallet.chainId)) continue;
			const fees = input.replacement
				? quoteReplacementFees(input, market.baseFeePerGas, this.options.replacement)
				: input.request.fees && input.request.fees.type !== "auto"
					? input.request.fees
					: market.fees;
			const withoutGas = {
				chainId: input.wallet.chainId,
				address: input.wallet.address,
				to: input.request.to,
				value: input.request.value ?? 0n,
				data: input.request.data ?? "0x",
				fees,
			};
			const gas =
				input.replacement?.family[0]?.transaction.gas ??
				input.request.gas ??
				(await estimateGas(input, withoutGas, market, this.options, this.estimates));
			const intent: PreparedIntent = { ...withoutGas, gas };
			const anchor = this.quoteAnchors.get(market) ?? clockTimeAnchor(this.options.clock);
			this.quoteAnchors.set(market, anchor);
			const decision = (await this.options.gasPolicy?.evaluate({
				operationId: input.operationId,
				phase: input.replacement ? "replacement" : "initial",
				proposed: intent,
				quote: publicQuote({ quote: market, anchor }),
				executionFeeBoundWei: gas * feeCap(fees),
				control: input.control,
			})) ?? { action: "approve" };
			if (generation !== this.fees.generation(input.wallet.chainId)) continue;
			if (decision.action === "defer") {
				await this.defer(input, decision);
				forceRefresh = true;
				continue;
			}
			if (decision.action === "reject") this.rejectPolicy(input);
			const approved = this.applyPolicy(input, intent, decision);
			this.check(input.control, input.operationId);
			const quoted = Object.freeze({
				operationId: input.operationId,
				proposedGas: gas,
				intent: Object.freeze({ ...approved, fees: Object.freeze({ ...approved.fees }) }),
				quote: Object.freeze({ ...market, fees: Object.freeze({ ...approved.fees }) }),
			});
			this.issued.set(quoted, generation);
			this.issuedAnchors.set(quoted, anchor);
			return quoted;
		}
	}
	async prepare(input: PrepareInput): Promise<InternalSignedAttempt> {
		this.validateQuote(input);
		const { intent } = input.quoted;
		const { reservation } = input;
		if (
			reservation.chainId !== intent.chainId ||
			reservation.address.toLowerCase() !== intent.address.toLowerCase() ||
			reservation.operationId !== input.quoted.operationId
		) {
			throw new InvalidTransactionError({ field: "reservation", reason: "mismatch" });
		}
		return signAndValidate({
			operationId: input.quoted.operationId,
			transaction: { ...intent, nonce: reservation.nonce },
			signer: input.signer,
			control: input.control,
			createdAtMs: this.options.clock.now(),
			attemptIndex: 0,
		});
	}
	async prepareReplacement(input: PrepareReplacementInput): Promise<InternalSignedAttempt> {
		this.validateQuote(input);
		return prepareReplacementAttempt(input, this.options.replacement, this.options.clock.now());
	}

	private applyPolicy(
		input: QuoteInput,
		intent: PreparedIntent,
		decision: Extract<GasPolicyDecision, { action: "approve" }>,
	): PreparedIntent {
		const fees = decision.fees ?? intent.fees;
		const gas = decision.gas ?? intent.gas;
		if (
			fees.type !== intent.fees.type ||
			gas <= 0n ||
			feeCap(fees) < 0n ||
			(fees.type === "eip1559" &&
				(fees.maxPriorityFeePerGas < 0n || fees.maxPriorityFeePerGas > fees.maxFeePerGas))
		) {
			throw new InvalidTransactionError({ field: "policy", reason: "invalid" });
		}
		if (input.replacement && gas !== intent.gas) this.rejectPolicy(input);
		if (input.replacement && !sameOrHigher(fees, intent.fees)) this.rejectPolicy(input);
		if (input.replacement && !withinAbsoluteCaps(fees, this.options.replacement))
			this.rejectPolicy(input);
		return { ...intent, fees, gas };
	}

	private rejectPolicy(input: QuoteInput): never {
		if (input.replacement)
			throw new ReplacementLimitError({ operationId: input.operationId, reason: "policy" });
		throw new SubmissionFailedError({
			operationId: input.operationId,
			outcome: "not-submitted",
			stage: "preparation",
			category: "policy",
			message: "Gas policy rejected",
		});
	}

	private async defer(
		input: QuoteInput,
		decision: Extract<GasPolicyDecision, { action: "defer" }>,
	): Promise<void> {
		const remaining = input.control.deadlineMs - this.options.clock.now();
		if (remaining <= 0) this.check(input.control, input.operationId);
		if (!Number.isFinite(decision.waitMs) || decision.waitMs <= 0) {
			throw new InvalidTransactionError({ field: "policy.waitMs", reason: "invalid" });
		}
		try {
			await this.options.clock.sleep({
				durationMs: Math.min(decision.waitMs, remaining),
				signal: input.control.signal,
			});
		} catch {
			this.check(input.control, input.operationId);
		}
		this.check(input.control, input.operationId);
	}

	private validateQuote(input: PrepareInput): void {
		this.check(input.control, input.quoted.operationId);
		const now = this.options.clock.now();
		if (
			this.issued.get(input.quoted) !== this.fees.generation(input.quoted.intent.chainId) ||
			!this.fees.isCurrent(input.quoted.intent.chainId, input.quoted.quote)
		) {
			throw new QuoteExpiredError({
				operationId: input.quoted.operationId,
				expiresAtEpochMs: epochTime(
					this.issuedAnchors.get(input.quoted) ?? clockTimeAnchor(this.options.clock),
					input.quoted.quote.expiresAtMs,
				),
				observedAtEpochMs: epochTime(
					this.issuedAnchors.get(input.quoted) ?? clockTimeAnchor(this.options.clock),
					now,
				),
			});
		}
	}

	private check(control: OperationControl, operationId: string): void {
		if (control.signal.aborted)
			throw new OperationCancelledError({ operationId, stage: "preparation", reason: "caller" });
		if (!Number.isFinite(control.deadlineMs))
			throw new InvalidTransactionError({ field: "control.deadlineMs", reason: "invalid" });
		if (this.options.clock.now() >= control.deadlineMs)
			throw new DeadlineExceededError({
				operationId,
				stage: "preparation",
				deadlineMs: control.deadlineMs,
			});
	}
}
