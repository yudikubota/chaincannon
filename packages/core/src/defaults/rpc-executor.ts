import { RpcRequestError } from "../error-rpc.js";
import type { OperationControl } from "../interfaces/cancellation.js";
import type { RpcExecutor, RpcExecutorOptions } from "../interfaces/rpc-executor.js";
import { safeRpcLabel } from "../rpc-label.js";
import type {
	BroadcastEvidence,
	RpcHealthSnapshot,
	RpcReadInput,
	RpcReadMethod,
	RpcReadResult,
	RpcSendInput,
} from "../rpc-types.js";
import { rpcReadValue, rpcWireParams } from "./json-rpc-codec.js";
import { JsonRpcClient } from "./json-rpc-transport.js";
import { RpcRequestScope } from "./rpc-executor-control.js";
import { unavailableRpc } from "./rpc-executor-errors.js";
import { containedListener, endpointHealth } from "./rpc-executor-health.js";
import { handleReadFailure, readSharePartCount } from "./rpc-executor-read.js";
import {
	RpcEndpointSelector,
	type RpcExecutorContext,
	type Selection,
} from "./rpc-executor-selection.js";
import { sendOnEndpoint } from "./rpc-executor-send.js";
import { HealthBook } from "./rpc-health-book.js";
import { resolveHealthOptions } from "./rpc-health-options.js";
import { rpcMethodClass } from "./rpc-method-class.js";
import { PinBalancer } from "./rpc-pin-balancer.js";

/** Extra time a half-open probe may stay unreported before its slot frees. */
const PROBE_TTL_GRACE_MS = 1_000;

export class DefaultRpcExecutor implements RpcExecutor {
	readonly #context: RpcExecutorContext;
	readonly #selector: RpcEndpointSelector;
	#invocationCounter = 0;
	#closed = false;

	constructor(options: RpcExecutorOptions) {
		const health = resolveHealthOptions(options.health);
		const onHealthEvent = containedListener(options.onHealthEvent);
		this.#context = {
			options,
			requests: new RpcRequestScope(options.clock, () => this.#closed),
			balancer: new PinBalancer({
				clock: options.clock,
				enabled: health.enabled,
				repinIntervalMs: health.repinIntervalMs,
				onMove: (move) =>
					onHealthEvent({
						endpointId: move.from,
						transition: "pin-moved",
						cell: "send",
						reason: `${move.reason}; moved to ${move.to}`,
						atMs: options.clock.now(),
					}),
			}),
			book: new HealthBook(
				options.endpoints.map((endpoint) => endpoint.endpointId),
				{
					...health,
					clock: options.clock,
					cooldownMs: options.cooldownMs,
					maxCooldownMs: options.maxCooldownMs,
					probeTtlMs: options.requestTimeoutMs + PROBE_TTL_GRACE_MS,
					onEvent: onHealthEvent,
				},
			),
			endpoints: options.endpoints.map((config) => ({
				config,
				label: safeRpcLabel(config.url),
				client: new JsonRpcClient(config.url, options.requestTimeoutMs),
				quarantined: false,
				unsupportedMethods: new Set<string>(),
			})),
		};
		this.#selector = new RpcEndpointSelector(this.#context);
	}

	async read<M extends RpcReadMethod>(input: RpcReadInput<M>): Promise<RpcReadResult<M>> {
		const { options, requests, endpoints, book } = this.#context;
		const cell = rpcMethodClass(input.method);
		let last: RpcRequestError | undefined;
		const failed = new Set<string>();
		for (let attempt = 0; attempt < options.readMaxAttempts; attempt++) {
			const selection = await this.selectReadEndpoint(input, failed, last);
			const { endpoint, token } = selection;
			const parts = readSharePartCount(endpoints, input.method, failed, {
				attemptsLeft: options.readMaxAttempts - attempt,
				eligible: (item) => item === endpoint || this.#selector.eligible(item, cell),
			});
			const share = requests.share(input.control, parts);
			try {
				const raw = await requests.call(
					endpoint.client,
					input.method,
					rpcWireParams(input.method, input.params),
					share,
					"preparation",
				);
				const value = rpcReadValue(input.method, raw);
				book.report(token, { kind: "good" });
				return {
					value,
					endpointId: endpoint.config.endpointId,
					endpointLabel: endpoint.label,
					observedAtMs: options.clock.now(),
				};
			} catch (error) {
				last = this.handleReadError(selection, input, error, share.deadlineMs);
				failed.add(endpoint.config.endpointId);
			}
		}
		throw last ?? unavailableRpc("read");
	}

	async send(input: RpcSendInput): Promise<BroadcastEvidence> {
		const selection = await this.#selector.select({
			routing: input.routing,
			control: input.control,
			failed: new Set(),
			method: "eth_sendRawTransaction",
			stage: "broadcast",
		});
		const invocationId = `${selection.endpoint.config.endpointId}:${++this.#invocationCounter}`;
		return sendOnEndpoint(this.#context, selection, input, invocationId);
	}

	health(): readonly RpcHealthSnapshot[] {
		const { endpoints, book, balancer, options } = this.#context;
		const nowMs = options.clock.now();
		const weights = endpoints.map((item) =>
			item.quarantined ? 0 : book.weight(item.config.endpointId, "light"),
		);
		const total = weights.reduce((sum, weight) => sum + weight, 0);
		return endpoints.map((endpoint, index) =>
			endpointHealth(endpoint, {
				book,
				nowMs,
				weightShare: total > 0 ? (weights[index] ?? 0) / total : 0,
				pinnedWallets: balancer.pinnedWallets(endpoint.config.endpointId),
			}),
		);
	}

	async close(_control: OperationControl): Promise<void> {
		this.#closed = true;
		this.#selector.close();
		this.#context.balancer.clear();
	}

	private async selectReadEndpoint<M extends RpcReadMethod>(
		input: RpcReadInput<M>,
		failed: Set<string>,
		last?: RpcRequestError,
	): Promise<Selection> {
		try {
			return await this.#selector.select({
				routing: input.routing,
				control: input.control,
				failed,
				method: input.method,
				stage: "preparation",
			});
		} catch (error) {
			if (last && error instanceof RpcRequestError && error.details.endpointId === "") throw last;
			throw error;
		}
	}

	private handleReadError<M extends RpcReadMethod>(
		selection: Selection,
		input: RpcReadInput<M>,
		error: unknown,
		shareDeadlineMs: number,
	): RpcRequestError {
		const { options, requests, book } = this.#context;
		const now = options.clock.now();
		const cancelled = input.control.signal.aborted || now >= input.control.deadlineMs;
		if (cancelled) book.report(selection.token, { kind: "none" });
		requests.assert(input.control, "preparation");
		return handleReadFailure(selection.endpoint, input.method, error, {
			book,
			token: selection.token,
			shareExpired: now >= shareDeadlineMs,
			cancelled,
		});
	}
}
