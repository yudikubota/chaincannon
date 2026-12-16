import type { OperationControl } from "../interfaces/cancellation.js";
import type { RpcExecutorOptions } from "../interfaces/rpc-executor.js";
import type { RpcCellClass } from "../interfaces/rpc-health.js";
import type { RpcRouting } from "../rpc-types.js";
import { rpcReadValue } from "./json-rpc-codec.js";
import { RpcRateLimitError } from "./json-rpc-errors.js";
import type { RpcRequestScope, RpcStage } from "./rpc-executor-control.js";
import {
	isTransientRpcError,
	isValidRpcError,
	unavailableRpc,
	unsupportedRpc,
} from "./rpc-executor-errors.js";
import { type RpcEndpointState, SLOW_ENDPOINT_COOLDOWN_MS } from "./rpc-executor-health.js";
import { HalfOpenProber } from "./rpc-executor-probe.js";
import type { HealthBook, HealthToken } from "./rpc-health-book.js";
import { PROBE_RECHECK_MS } from "./rpc-health-breaker.js";
import { RATE_LIMIT_DEFAULT_MS, RATE_LIMIT_MIN_MS } from "./rpc-health-cell.js";
import { type HealthOutcome, healthOutcomeOf } from "./rpc-health-outcome.js";
import { rpcMethodClass } from "./rpc-method-class.js";
import type { PinBalancer } from "./rpc-pin-balancer.js";
import { SmoothWeightedRoundRobin } from "./rpc-selector.js";

/** Shared executor state handed to the selection and send helpers. */
export interface RpcExecutorContext {
	readonly options: RpcExecutorOptions;
	readonly endpoints: RpcEndpointState[];
	readonly requests: RpcRequestScope;
	readonly book: HealthBook;
	readonly balancer: PinBalancer;
}

/** One selection request: the caller's routing, control and the endpoints already failed this call. */
export interface SelectionRequest {
	readonly routing: RpcRouting;
	readonly control: OperationControl;
	readonly failed: Set<string>;
	readonly method: string;
	readonly stage: RpcStage;
}

/** A verified endpoint plus the health token its single request must report through. */
export interface Selection {
	readonly endpoint: RpcEndpointState;
	readonly token: HealthToken;
}

/** docs/design/reliability.md §3: an explicitly targeted hash probe may inspect a cooling endpoint. */
export function isTargetedProbe(
	routing: RpcRouting,
	method: string,
	target: readonly RpcEndpointState[],
	endpoints: readonly RpcEndpointState[],
): boolean {
	if (method !== "eth_getTransactionReceipt" && method !== "eth_getTransactionByHash") return false;
	if (target.length !== 1 || endpoints.length < 2) return false;
	return endpoints.every(
		(endpoint) =>
			endpoint === target[0] || routing.excludeEndpointIds?.includes(endpoint.config.endpointId),
	);
}

/** A broadcast retry only prefers other endpoints; when none is eligible now it may reuse an excluded one. */
export function selectionPool(
	notExcluded: RpcEndpointState[],
	viable: RpcEndpointState[],
	method: string,
	eligible: (endpoint: RpcEndpointState) => boolean,
): RpcEndpointState[] {
	if (notExcluded.length === 0) return viable;
	if (method !== "eth_sendRawTransaction") return notExcluded;
	return notExcluded.some(eligible) ? notExcluded : viable;
}

/** Picks a verified endpoint for one call, waiting abortably while every candidate cools down. */
export class RpcEndpointSelector {
	private readonly weighted = new SmoothWeightedRoundRobin();
	private readonly prober: HalfOpenProber;

	constructor(private readonly context: RpcExecutorContext) {
		this.prober = new HalfOpenProber(context);
	}

	close(): void {
		this.prober.close();
	}

	eligible(endpoint: RpcEndpointState, cell: RpcCellClass): boolean {
		return this.context.book.availability(endpoint.config.endpointId, cell).ok;
	}

	async select(request: SelectionRequest): Promise<Selection> {
		const { routing, control, failed, method, stage } = request;
		const { endpoints, requests, book } = this.context;
		const cell = rpcMethodClass(method);
		const eligible = (item: RpcEndpointState) => this.eligible(item, cell);
		for (;;) {
			requests.assert(control, stage);
			const viable = endpoints.filter(
				(item) => !item.quarantined && !item.unsupportedMethods.has(method),
			);
			const notExcluded = viable.filter(
				(item) => !routing.excludeEndpointIds?.includes(item.config.endpointId),
			);
			const pool = selectionPool(notExcluded, viable, method, eligible);
			let candidates = pool.filter(eligible);
			if (candidates.length === 0 && isTargetedProbe(routing, method, notExcluded, endpoints))
				candidates = pool;
			const preferred = candidates.filter((item) => !failed.has(item.config.endpointId));
			const available = preferred.length > 0 ? preferred : candidates;
			if (available.length === 0) {
				await this.waitForPool(pool, request, cell);
				continue;
			}
			const endpoint = this.pick(available, routing.wallet, cell);
			const id = endpoint.config.endpointId;
			const token = book.begin(id, cell, this.isProbe(id, cell));
			if (await this.verifySelectedEndpoint(endpoint, token, request)) {
				if (cell === "send") this.context.balancer.recordSend(id, routing.wallet?.toLowerCase());
				this.prober.probeIdle(routing.chainId);
				return { endpoint, token };
			}
			failed.add(id);
		}
	}

	private isProbe(endpointId: string, cell: RpcCellClass): boolean {
		const availability = this.context.book.availability(endpointId, cell);
		return availability.ok && availability.probe;
	}

	private async waitForPool(
		pool: RpcEndpointState[],
		request: SelectionRequest,
		cell: RpcCellClass,
	): Promise<void> {
		const { endpoints, options, requests, book } = this.context;
		if (pool.length === 0) {
			const unsupported = endpoints.find(
				(item) => !item.quarantined && item.unsupportedMethods.has(request.method),
			);
			if (unsupported)
				throw unsupportedRpc(
					{ endpointId: unsupported.config.endpointId, endpointLabel: unsupported.label },
					request.method,
				);
			throw unavailableRpc(request.method);
		}
		// Block receipts are an optional optimisation; the tracker falls back to per-hash reads.
		if (cell === "heavy") throw unavailableRpc(request.method);
		const halfOpen = pool.filter(
			(item) => book.breaker(item.config.endpointId).state === "half-open",
		);
		// Sends never probe a half-open endpoint themselves; a light chain-id read does it for them.
		const target =
			cell === "send" ? halfOpen.find((item) => this.prober.canProbe(item)) : undefined;
		// A probe without a verdict holds its slot (or opens the breaker), so re-selecting cannot loop.
		if (target) {
			await this.prober.probe(target, request.routing.chainId, request.control, request.stage);
			return;
		}
		const now = options.clock.now();
		const retryAt = Math.min(...pool.map((item) => this.retryAtMs(item, cell, now)));
		const waitMs = halfOpen.length > 0 ? Math.min(PROBE_RECHECK_MS, retryAt - now) : retryAt - now;
		await requests.wait(request.control, Math.max(1, waitMs), request.stage);
	}

	/** A send blocked on a half-open endpoint progresses only once a light probe may run there. */
	private retryAtMs(endpoint: RpcEndpointState, cell: RpcCellClass, nowMs: number): number {
		const { book } = this.context;
		const id = endpoint.config.endpointId;
		const availability = book.availability(id, cell);
		const at = availability.ok ? nowMs : availability.retryAtMs;
		if (cell !== "send" || book.breaker(id).state !== "half-open") return at;
		const light = book.availability(id, "light");
		return light.ok ? at : Math.max(at, light.retryAtMs);
	}

	private cancelled(control: OperationControl): boolean {
		return control.signal.aborted || this.context.options.clock.now() >= control.deadlineMs;
	}

	private async verifySelectedEndpoint(
		endpoint: RpcEndpointState,
		token: HealthToken,
		request: SelectionRequest,
	): Promise<boolean> {
		const { book, requests } = this.context;
		try {
			if ((await this.verifyChain(endpoint, request)) === request.routing.chainId) return true;
			endpoint.quarantined = true;
		} catch (error) {
			const cancelled = this.cancelled(request.control);
			book.report(token, cancelled ? { kind: "none" } : chainCheckOutcome(error));
			requests.assert(request.control, request.stage);
			const parkMs = chainCheckParkMs(error);
			if (parkMs !== undefined) book.park(endpoint.config.endpointId, parkMs);
			else if (isValidRpcError(error)) endpoint.quarantined = true;
			return false;
		}
		book.report(token, { kind: "none" });
		return false;
	}

	/** A wallet's send goes through the pin balancer; its reads follow the pin while it is eligible. */
	private pick(
		candidates: RpcEndpointState[],
		wallet: string | undefined,
		cell: RpcCellClass,
	): RpcEndpointState {
		const { balancer, book } = this.context;
		const key = wallet?.toLowerCase();
		if (key && cell === "send") {
			const chosen = balancer.choose({
				wallet: key,
				candidates: candidates.map((item) => ({
					id: item.config.endpointId,
					weight: book.weight(item.config.endpointId, "send"),
					score: book.score(item.config.endpointId, "send"),
				})),
				sendable: (endpointId) => this.sendable(endpointId),
			});
			return candidates.find((item) => item.config.endpointId === chosen) as RpcEndpointState;
		}
		const pinnedId = key ? balancer.pinnedEndpoint(key) : undefined;
		const pinned = candidates.find((item) => item.config.endpointId === pinnedId);
		if (pinned) return pinned;
		return this.weighted.pick(cell, candidates, endpointIdOf, (item) =>
			book.weight(item.config.endpointId, cell),
		);
	}

	private sendable(endpointId: string): boolean {
		const endpoint = this.context.endpoints.find((item) => item.config.endpointId === endpointId);
		if (!endpoint || endpoint.quarantined) return false;
		if (endpoint.unsupportedMethods.has("eth_sendRawTransaction")) return false;
		return this.context.book.availability(endpointId, "send").ok;
	}

	private async verifyChain(
		endpoint: RpcEndpointState,
		request: SelectionRequest,
	): Promise<number> {
		if (endpoint.chainId !== undefined) return endpoint.chainId;
		const { requests } = this.context;
		const share = requests.share(request.control, 2);
		const value = await requests.call(endpoint.client, "eth_chainId", [], share, request.stage);
		const chainId = rpcReadValue("eth_chainId", value);
		endpoint.chainId = chainId;
		return chainId;
	}
}

function endpointIdOf(endpoint: RpcEndpointState): string {
	return endpoint.config.endpointId;
}

/** Transient answers and rate limits on the chain check park the endpoint so selection cannot hot-loop. */
function chainCheckParkMs(error: unknown): number | undefined {
	if (isTransientRpcError(error)) return SLOW_ENDPOINT_COOLDOWN_MS;
	if (error instanceof RpcRateLimitError && error.clearsQuickly)
		return Math.max(RATE_LIMIT_MIN_MS, error.retryAfterMs ?? RATE_LIMIT_DEFAULT_MS);
	return undefined;
}

function chainCheckOutcome(error: unknown): HealthOutcome {
	if (chainCheckParkMs(error) !== undefined || isValidRpcError(error))
		return { kind: "none" } as const;
	return healthOutcomeOf(error, { shareExpired: true, cancelled: false });
}
