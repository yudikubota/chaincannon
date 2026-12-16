import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import type { AttemptInvocation, BroadcastEvidence, RpcSendInput } from "../rpc-types.js";
import { matchesSubmittedHash, sendErrorEvidence } from "./rpc-executor-errors.js";
import type { RpcExecutorContext, Selection } from "./rpc-executor-selection.js";
import { healthOutcomeOf } from "./rpc-health-outcome.js";

/** One eth_sendRawTransaction invocation on an already selected endpoint; docs/design/reliability.md §3. */
export async function sendOnEndpoint(
	context: RpcExecutorContext,
	selection: Selection,
	input: RpcSendInput,
	invocationId: string,
): Promise<BroadcastEvidence> {
	const { options, requests, book } = context;
	const { endpoint, token } = selection;
	const invocation: AttemptInvocation = {
		hash: input.attempt.hash,
		invocationId,
		invokedAtMs: options.clock.now(),
		endpointId: endpoint.config.endpointId,
		endpointLabel: endpoint.label,
	};
	requests.assert(input.control, "broadcast");
	await input.beforeInvoke(invocation);
	requests.assert(input.control, "broadcast");
	let callStarted = false;
	try {
		const returned = await requests.call(
			endpoint.client,
			"eth_sendRawTransaction",
			[input.attempt.serialized],
			input.control,
			"broadcast",
			() => {
				input.onInvoked?.(invocation);
				callStarted = true;
			},
		);
		if (!matchesSubmittedHash(returned, input.attempt.hash)) {
			book.report(token, { kind: "hard", censored: false });
			return {
				...invocation,
				kind: "unknown",
				cause: {
					name: "HashMismatch",
					message: "RPC returned a malformed or different transaction hash",
				},
			};
		}
		book.report(token, { kind: "good" });
		return { ...invocation, kind: "accepted", via: "hash" };
	} catch (error) {
		if (
			!callStarted &&
			(error instanceof OperationCancelledError || error instanceof DeadlineExceededError)
		)
			throw error;
		const cancelled =
			input.control.signal.aborted || options.clock.now() >= input.control.deadlineMs;
		// Health only decides future routing; the evidence mapping is the outcome contract.
		const mapped = sendErrorEvidence(invocation, error, {
			replacement: input.attempt.attemptIndex > 0,
			cancelled,
		});
		book.report(token, healthOutcomeOf(error, { shareExpired: false, cancelled }));
		if (mapped.unsupported) endpoint.unsupportedMethods.add("eth_sendRawTransaction");
		return mapped.evidence;
	}
}
