import type { OperationControl } from "../../src/interfaces/cancellation.js";
import type { Clock } from "../../src/interfaces/clock.js";
import type { RpcExecutor } from "../../src/interfaces/rpc-executor.js";
import type { SanitizedCause } from "../../src/lifecycle-types.js";
import type {
	AttemptInvocation,
	BroadcastEvidence,
	RpcHealthSnapshot,
	RpcReadInput,
	RpcReadMethod,
	RpcReadResult,
	RpcRejection,
	RpcSendInput,
} from "../../src/rpc-types.js";
import { FakeScriptExhaustedError } from "./fake-errors.js";

export type ScriptedSendOutcome =
	| { readonly kind: "accepted"; readonly via: "hash" | "already-known" | "lookup" }
	| { readonly kind: "rejected"; readonly rejection: RpcRejection }
	| { readonly kind: "unknown"; readonly cause: SanitizedCause };

type ReadStep<M extends RpcReadMethod> = (input: RpcReadInput<M>) => Promise<RpcReadResult<M>>;

/** Scripts record calls and return typed evidence; they do not emulate RPC behavior. */
export class FakeRpcExecutor implements RpcExecutor {
	readonly reads: RpcReadInput[] = [];
	readonly sends: RpcSendInput[] = [];
	readonly invocations: AttemptInvocation[] = [];
	readonly callOrder: string[] = [];
	private readonly readScripts = new Map<RpcReadMethod, unknown[]>();
	private readonly sendScripts: ScriptedSendOutcome[] = [];
	private nextInvocation = 1;
	private closed = false;

	constructor(
		private readonly clock: Clock,
		private readonly endpointId = "fake-rpc",
		private readonly endpointLabel = "https://fake-rpc.invalid",
	) {}

	enqueueRead<M extends RpcReadMethod>(method: M, result: RpcReadResult<M>): void {
		this.enqueueReadStep(method, async () => result);
	}

	enqueueReadError<M extends RpcReadMethod>(method: M, error: Error): void {
		this.enqueueReadStep(method, async () => {
			throw error;
		});
	}

	enqueueReadStep<M extends RpcReadMethod>(method: M, handler: ReadStep<M>): void {
		const queue = this.readScripts.get(method) ?? [];
		queue.push(handler);
		this.readScripts.set(method, queue);
	}

	enqueueSend(outcome: ScriptedSendOutcome): void {
		this.sendScripts.push(outcome);
	}

	async read<M extends RpcReadMethod>(input: RpcReadInput<M>): Promise<RpcReadResult<M>> {
		this.reads.push(input);
		this.callOrder.push(`read:${input.method}`);
		const step = this.readScripts.get(input.method)?.shift() as ReadStep<M> | undefined;
		if (!step) throw new FakeScriptExhaustedError(input.method);
		return step(input);
	}

	async send(input: RpcSendInput): Promise<BroadcastEvidence> {
		this.sends.push(input);
		const outcome = this.sendScripts.shift();
		if (!outcome) throw new FakeScriptExhaustedError("eth_sendRawTransaction");
		const invocation: AttemptInvocation = {
			hash: input.attempt.hash,
			endpointId: this.endpointId,
			endpointLabel: this.endpointLabel,
			invocationId: `fake-${this.nextInvocation++}`,
			invokedAtMs: this.clock.now(),
		};
		this.invocations.push(invocation);
		this.callOrder.push("beforeInvoke");
		await input.beforeInvoke(invocation);
		input.onInvoked?.(invocation);
		this.callOrder.push("send:result");
		return { ...invocation, ...outcome };
	}

	health(): readonly RpcHealthSnapshot[] {
		return [
			{
				endpointId: this.endpointId,
				endpointLabel: this.endpointLabel,
				state: this.closed ? "quarantined" : "eligible",
				failures: 0,
				unsupportedMethods: [],
			},
		];
	}

	async close(_control: OperationControl): Promise<void> {
		this.closed = true;
	}
}
