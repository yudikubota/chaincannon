import { BPS_DENOMINATOR } from "../defaults-constants.js";
import { SubmissionFailedError } from "../error-classes.js";
import { RpcRequestError } from "../error-rpc.js";
import type { QuoteInput, TransactionPreparerOptions } from "../interfaces/transaction-preparer.js";
import type { InternalFeeQuote, PreparedIntent } from "../lifecycle-types.js";
import { ceilDiv } from "./fee-math.js";
import type { GasEstimateCache } from "./gas-estimate-cache.js";
import { isTransientReadFailure } from "./rpc-executor-read.js";
import {
	retryTransientRead,
	runSharedRead,
	waitForShared,
} from "./transaction-preparer-control.js";

export async function estimateGas(
	input: QuoteInput,
	intent: Omit<PreparedIntent, "gas">,
	quote: InternalFeeQuote,
	options: TransactionPreparerOptions,
	cache: GasEstimateCache,
): Promise<bigint> {
	try {
		const estimate = await retryTransientRead(
			() => estimateOnce(input, intent, quote, options, cache),
			{ control: input.control, clock: options.clock, operationId: input.operationId },
		);
		return ceilDiv(estimate * options.gasLimitMultiplierBps, BPS_DENOMINATOR);
	} catch (error) {
		if (
			error instanceof RpcRequestError &&
			error.details.kind === "rejected" &&
			!isTransientReadFailure(error)
		) {
			throw new SubmissionFailedError(
				{
					operationId: input.operationId,
					outcome: "not-submitted",
					stage: "preparation",
					category: "estimation",
					message: "Gas estimation rejected",
					cause: error.details.cause,
				},
				error,
			);
		}
		throw error;
	}
}

function estimateOnce(
	input: QuoteInput,
	intent: Omit<PreparedIntent, "gas">,
	quote: InternalFeeQuote,
	options: TransactionPreparerOptions,
	cache: GasEstimateCache,
): Promise<bigint> {
	const work = cache.estimate({
		intent,
		blockHash: quote.blockHash,
		nowMs: options.clock.now(),
		load: async () => {
			const result = await runSharedRead(options.clock, (control) =>
				options.rpc.read({
					method: "eth_estimateGas",
					params: [intent, quote.blockNumber],
					routing: { chainId: input.wallet.chainId, wallet: input.wallet.address },
					control,
				}),
			);
			return result.value;
		},
	});
	return waitForShared(work, input.control, options.clock, input.operationId);
}
