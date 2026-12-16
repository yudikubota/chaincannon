import type { OperationControl } from "../interfaces/cancellation.js";
import { rpcReadValue } from "./json-rpc-codec.js";
import { MIN_READ_SHARE_MS, type RpcStage } from "./rpc-executor-control.js";
import type { RpcEndpointState } from "./rpc-executor-health.js";
import type { RpcExecutorContext } from "./rpc-executor-selection.js";
import { type HealthOutcome, healthOutcomeOf } from "./rpc-health-outcome.js";

/** Light eth_chainId probes of half-open endpoints; docs/design/provider-health.md §4 and §11. */
export class HalfOpenProber {
	private readonly closing = new AbortController();

	constructor(private readonly context: RpcExecutorContext) {}

	/** Half-open, probe slot free, not parked and light cell not rate-limited. */
	canProbe(endpoint: RpcEndpointState): boolean {
		const { book } = this.context;
		const id = endpoint.config.endpointId;
		if (endpoint.quarantined || book.breaker(id).state !== "half-open") return false;
		const light = book.availability(id, "light");
		return light.ok && light.probe;
	}

	/** Starts one background probe per eligible half-open endpoint, so recovery needs no read traffic. */
	probeIdle(chainId: number): void {
		for (const endpoint of this.context.endpoints) {
			if (!this.canProbe(endpoint)) continue;
			void this.probe(endpoint, chainId, this.backgroundControl(), "preparation").catch(() => {});
		}
	}

	/** One probe on a claimed slot; true only when the endpoint answered the expected chain id. */
	async probe(
		endpoint: RpcEndpointState,
		chainId: number,
		control: OperationControl,
		stage: RpcStage,
	): Promise<boolean> {
		const { book, requests } = this.context;
		const token = book.begin(endpoint.config.endpointId, "light", true);
		const outcome = await this.outcome(endpoint, chainId, control, stage);
		book.report(token, outcome);
		requests.assert(control, stage);
		return outcome.kind === "good";
	}

	close(): void {
		this.closing.abort();
	}

	private async outcome(
		endpoint: RpcEndpointState,
		chainId: number,
		control: OperationControl,
		stage: RpcStage,
	): Promise<HealthOutcome> {
		const { requests, options } = this.context;
		try {
			const share = requests.share(control, 2);
			const value = await requests.call(endpoint.client, "eth_chainId", [], share, stage);
			if (rpcReadValue("eth_chainId", value) === chainId) return { kind: "good" };
			// Same rule as the first chain check: an endpoint on another chain is never used again.
			endpoint.quarantined = true;
			return { kind: "hard", censored: false };
		} catch (error) {
			const cancelled = control.signal.aborted || options.clock.now() >= control.deadlineMs;
			return probeErrorOutcome(error, cancelled);
		}
	}

	/** Outlives the probe's own share, so a share expiry reads as slowness, not as a cancellation. */
	private backgroundControl(): OperationControl {
		const { options } = this.context;
		const budgetMs = 2 * Math.max(MIN_READ_SHARE_MS, options.requestTimeoutMs);
		return { signal: this.closing.signal, deadlineMs: options.clock.now() + budgetMs };
	}
}

/** A semantic error answer to eth_chainId proves nothing about recovery: no verdict. */
function probeErrorOutcome(error: unknown, cancelled: boolean): HealthOutcome {
	const outcome = healthOutcomeOf(error, { shareExpired: !cancelled, cancelled });
	if (outcome.kind === "good" || outcome.kind === "neutral") return { kind: "none" };
	return outcome;
}
