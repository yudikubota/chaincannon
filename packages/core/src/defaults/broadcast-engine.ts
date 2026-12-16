import { DeadlineExceededError, OperationCancelledError } from "../error-classes.js";
import { RpcRequestError } from "../error-rpc.js";
import type { BroadcastEngine, BroadcastEngineOptions } from "../interfaces/broadcast-engine.js";
import type {
	AttemptInvocation,
	BroadcastEvidence,
	BroadcastInput,
	BroadcastResult,
	RpcRejection,
} from "../rpc-types.js";
import { classify } from "./broadcast-classification.js";
import { probeKnownHashes } from "./broadcast-probe.js";

interface InvocationState {
	committed: boolean;
	callbackFailed: boolean;
}
interface InvocationOutcome {
	readonly evidence?: BroadcastEvidence;
	readonly ambiguous: boolean;
}

function hasEarlierExposure(input: BroadcastInput): boolean {
	return input.exposures.some(
		(exposure) => exposure.uncertain || exposure.accepted || !!exposure.pendingInvocation,
	);
}

function hasKnownPredecessor(input: BroadcastInput): boolean {
	return input.exposures.some(
		(exposure) =>
			exposure.hash !== input.attempt.hash &&
			(exposure.uncertain || exposure.accepted || !!exposure.pendingInvocation),
	);
}

function hasAcceptedExposure(input: BroadcastInput): boolean {
	return input.exposures.some((exposure) => exposure.accepted);
}

function lastDefiniteRejection(evidence: readonly BroadcastEvidence[]): RpcRejection | undefined {
	const last = evidence.at(-1);
	return last?.kind === "rejected" && evidence.every((item) => item.kind === "rejected")
		? last.rejection
		: undefined;
}

async function commitInvocation(
	input: BroadcastInput,
	state: InvocationState,
	invocation: AttemptInvocation,
): Promise<void> {
	try {
		await input.beforeInvoke(invocation);
		state.committed = true;
	} catch (error) {
		state.callbackFailed = true;
		throw error;
	}
}

function isUnavailable(error: unknown): boolean {
	return (
		error instanceof RpcRequestError ||
		error instanceof DeadlineExceededError ||
		error instanceof OperationCancelledError
	);
}

export class DefaultBroadcastEngine implements BroadcastEngine {
	constructor(private readonly options: BroadcastEngineOptions) {}

	async broadcast(input: BroadcastInput): Promise<BroadcastResult> {
		const { clock, retry } = this.options;
		const deadlineMs = Math.min(input.control.deadlineMs, clock.now() + retry.timeoutMs);
		const evidence: BroadcastEvidence[] = [];
		let excluded: string[] = [];
		let backoffMs = retry.initialBackoffMs;
		let uncertain = hasEarlierExposure(input);

		for (let count = 0; count < retry.maxInvocations; count++) {
			const unavailable = this.beforeAttempt(input, deadlineMs, evidence, uncertain);
			if (unavailable) return unavailable;
			const invocation = await this.invoke(input, deadlineMs, excluded, uncertain);
			if (invocation.ambiguous) return this.unknown(input, evidence, this.reason(input));
			const result = invocation.evidence;
			if (!result) return this.unresolved(input, evidence, this.reason(input));
			evidence.push(result);
			await input.onEvidence(result);
			if (result.kind === "unknown") uncertain = true;
			const resolution = await this.resolve(input, deadlineMs, result, evidence, uncertain);
			if (resolution) return resolution;
			excluded = [result.endpointId];
			if (count + 1 === retry.maxInvocations) break;
			if (clock.now() + backoffMs >= deadlineMs) break;
			const slept = await this.sleep(backoffMs, input.control.signal);
			if (!slept) return this.unresolved(input, evidence, "cancelled");
			backoffMs = Math.min(backoffMs * 2, retry.maxBackoffMs);
		}
		if (evidence.length === 0 && !uncertain) {
			throw new DeadlineExceededError({ stage: "broadcast", deadlineMs });
		}
		return this.unresolved(input, evidence, this.reason(input));
	}

	private beforeAttempt(
		input: BroadcastInput,
		deadlineMs: number,
		evidence: readonly BroadcastEvidence[],
		uncertain: boolean,
	): BroadcastResult | undefined {
		if (input.control.signal.aborted) {
			if (evidence.length === 0 && !uncertain)
				throw new OperationCancelledError({ stage: "broadcast", reason: "caller" });
			return this.unresolved(input, evidence, "cancelled");
		}
		if (this.options.clock.now() < deadlineMs) return undefined;
		if (evidence.length === 0 && !uncertain)
			throw new DeadlineExceededError({ stage: "broadcast", deadlineMs });
		return this.unresolved(input, evidence, "budget");
	}

	private async invoke(
		input: BroadcastInput,
		deadlineMs: number,
		excludeEndpointIds: readonly string[],
		priorExposure: boolean,
	): Promise<InvocationOutcome> {
		const state: InvocationState = { committed: false, callbackFailed: false };
		try {
			const evidence = await this.options.rpc.send({
				attempt: input.attempt,
				routing: { chainId: input.ref.chainId, wallet: input.ref.wallet, excludeEndpointIds },
				control: { signal: input.control.signal, deadlineMs },
				beforeInvoke: (invocation) => commitInvocation(input, state, invocation),
				onInvoked: input.onInvoked,
			});
			return { evidence, ambiguous: false };
		} catch (error) {
			if (state.callbackFailed || !isUnavailable(error) || (!state.committed && !priorExposure))
				throw error;
			return { ambiguous: state.committed };
		}
	}

	private async resolve(
		input: BroadcastInput,
		deadlineMs: number,
		result: BroadcastEvidence,
		evidence: readonly BroadcastEvidence[],
		uncertain: boolean,
	): Promise<BroadcastResult | undefined> {
		const action = classify(result);
		const acceptedEarlier = hasAcceptedExposure(input);
		if (action === "accepted") {
			return { outcome: "accepted", hash: input.attempt.hash, evidence };
		}
		if (action.startsWith("probe-")) {
			const found = await probeKnownHashes(
				input,
				this.options.rpc,
				this.options.clock,
				deadlineMs,
				result.endpointId,
			);
			if (found)
				return { outcome: "accepted", hash: found.hash, inclusion: found.inclusion, evidence };
		}
		if (result.kind === "rejected" && acceptedEarlier && action !== "retry-elsewhere")
			return { outcome: "unknown", evidence, reason: "predecessor-rejected" };
		if (action === "nonce-too-high" && result.kind === "rejected" && !uncertain)
			return { outcome: "definitively-rejected", evidence, rejection: result.rejection };
		if (action === "probe-conflict" || action === "nonce-conflict" || action === "nonce-too-high") {
			return { outcome: "unknown", evidence, reason: "nonce-conflict" };
		}
		if (action === "probe-underpriced") {
			return {
				outcome: "unknown",
				evidence,
				reason: hasKnownPredecessor(input) ? "underpriced" : "nonce-conflict",
			};
		}
		if (action === "definitive-rejection" && result.kind === "rejected" && !uncertain) {
			return { outcome: "definitively-rejected", evidence, rejection: result.rejection };
		}
		return undefined;
	}

	private async sleep(durationMs: number, signal: AbortSignal): Promise<boolean> {
		try {
			await this.options.clock.sleep({ durationMs, signal });
			return true;
		} catch {
			return false;
		}
	}

	private reason(input: BroadcastInput): "cancelled" | "budget" {
		return input.control.signal.aborted ? "cancelled" : "budget";
	}

	private unresolved(
		input: BroadcastInput,
		evidence: readonly BroadcastEvidence[],
		reason: "cancelled" | "budget",
	): BroadcastResult {
		const rejection = lastDefiniteRejection(evidence);
		if (rejection && hasAcceptedExposure(input))
			return { outcome: "unknown", evidence, reason: "predecessor-rejected" };
		if (rejection && !hasEarlierExposure(input))
			return { outcome: "definitively-rejected", evidence, rejection };
		return this.unknown(input, evidence, reason);
	}

	/** An accepted earlier attempt stays tracked; an unresolved later invocation cannot undo it. */
	private unknown(
		input: BroadcastInput,
		evidence: readonly BroadcastEvidence[],
		reason: "cancelled" | "budget",
	): BroadcastResult {
		if (hasAcceptedExposure(input))
			return { outcome: "unknown", evidence, reason: "predecessor-accepted" };
		return { outcome: "unknown", evidence, reason };
	}
}
