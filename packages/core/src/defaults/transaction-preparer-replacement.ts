import { InvalidTransactionError } from "../error-classes.js";
import { ReplacementLimitError } from "../error-state.js";
import type {
	PrepareReplacementInput,
	QuoteInput,
	ReplacementOptions,
} from "../interfaces/transaction-preparer.js";
import type { InternalSignedAttempt, ResolvedFees } from "../lifecycle-types.js";
import { replacementFees } from "./fee-math.js";
import { signAndValidate } from "./transaction-preparer-sign.js";
import {
	highestExposedFees,
	sameExecution,
	sameOrHigher,
	sameRequest,
	withinAbsoluteCaps,
} from "./transaction-preparer-validation.js";

export function quoteReplacementFees(
	input: QuoteInput,
	baseFeePerGas: bigint | undefined,
	options: ReplacementOptions,
): ResolvedFees {
	const context = input.replacement;
	const first = context?.family[0];
	if (!context || !first)
		throw new InvalidTransactionError({ field: "replacement", reason: "missing" });
	if (context.replacementsCreated >= options.maxReplacements) {
		throw new ReplacementLimitError({ operationId: input.operationId, reason: "count" });
	}
	const highest = highestExposedFees(context.family, context.exposures);
	if (!highest) throw new InvalidTransactionError({ field: "exposure", reason: "missing" });
	if (!sameRequest(first.transaction, input.request, input.wallet.chainId, input.wallet.address)) {
		throw new InvalidTransactionError({ field: "replacement", reason: "mismatch" });
	}
	return replacementFees({
		operationId: input.operationId,
		initial: first.transaction.fees,
		previous: highest,
		freshBaseFeePerGas: baseFeePerGas,
		options,
	});
}

export async function prepareReplacementAttempt(
	input: PrepareReplacementInput,
	options: ReplacementOptions,
	createdAtMs: number,
): Promise<InternalSignedAttempt> {
	if (
		input.reservation.operationId !== input.quoted.operationId ||
		input.reservation.chainId !== input.quoted.intent.chainId ||
		input.reservation.address.toLowerCase() !== input.quoted.intent.address.toLowerCase()
	) {
		throw new InvalidTransactionError({ field: "reservation", reason: "mismatch" });
	}
	if (input.replacementsCreated >= options.maxReplacements) {
		throw new ReplacementLimitError({ operationId: input.quoted.operationId, reason: "count" });
	}
	const first = input.family[0]?.transaction;
	if (
		!first ||
		!sameExecution(first, input.quoted.intent) ||
		first.nonce !== input.reservation.nonce
	) {
		throw new InvalidTransactionError({ field: "replacement", reason: "mismatch" });
	}
	const previous = highestExposedFees(input.family, input.exposures);
	if (!previous) throw new InvalidTransactionError({ field: "exposure", reason: "missing" });
	const minimum = replacementFees({
		operationId: input.quoted.operationId,
		initial: first.fees,
		previous,
		freshBaseFeePerGas: input.quoted.quote.baseFeePerGas,
		options,
	});
	const candidate = input.quoted.intent.fees;
	if (!sameOrHigher(candidate, minimum) || !withinAbsoluteCaps(candidate, options)) {
		throw new ReplacementLimitError({ operationId: input.quoted.operationId, reason: "policy" });
	}
	return signAndValidate({
		operationId: input.quoted.operationId,
		transaction: { ...input.quoted.intent, nonce: first.nonce },
		signer: input.signer,
		control: input.control,
		createdAtMs,
		attemptIndex: input.replacementsCreated + 1,
	});
}
