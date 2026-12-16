import type { ChainCannonBench, CloseResult, Result, RpcEndpointOptions } from "@chaincannon/bench";
import type { Address } from "viem";
import type { ChaosProxy } from "./chaos-proxy.js";
import { ChaosSchedule } from "./chaos-schedule.js";
import { encodeMint } from "./counter-contract.js";
import type { RunPlan } from "./plan.js";
import type { CostEstimate } from "./preflight.js";
import { RunRecorder } from "./recorder.js";
import { buildCannon, type CannonBundle } from "./run-setup.js";
import type { DimensionSession } from "./session.js";
import { SpendGuard } from "./spend-guard.js";

export interface SendPhaseInput {
	readonly session: DimensionSession;
	readonly plan: RunPlan;
	readonly estimate: CostEstimate;
	readonly counter: Address;
	readonly idBase: bigint;
	readonly deployWei: bigint;
	readonly proxy?: ChaosProxy;
	/** Called as soon as the first top-up may have been submitted. */
	readonly onFunded: () => void;
}

export interface SendOutcome {
	readonly result: Result;
	readonly closeResult: CloseResult;
	readonly recorder: RunRecorder;
	readonly guard: SpendGuard;
	readonly chaos?: ChaosSchedule;
}

/** Chaos proxy replaces the first endpoint; the rest of the pool is untouched. */
export function endpointsFor(
	session: DimensionSession,
	proxy: ChaosProxy | undefined,
): RpcEndpointOptions[] {
	const [first, ...rest] = session.chain.rpcEndpoints;
	if (!proxy || !first) return [...session.chain.rpcEndpoints];
	return [{ endpointId: first.endpointId, url: proxy.url }, ...rest];
}

export async function runSendPhase(input: SendPhaseInput): Promise<SendOutcome> {
	const { session, plan, estimate } = input;
	const endpoints = endpointsFor(session, input.proxy);
	const bundle = buildCannon({ session, endpoints, estimate });
	const cannon = bundle.cannon;
	const guard = new SpendGuard(
		session.args.maxSpendWei,
		estimate.l1FeePerTxWei,
		() => stopForSpendCap(cannon),
		input.deployWei,
	);
	const recorder = new RunRecorder((wei, isMint) => guard.recordGasCost(wei, isMint));
	recorder.attach(cannon);
	const chaos = input.proxy ? new ChaosSchedule(input.proxy, plan.chaos) : undefined;
	const outcome = await settle(drive({ ...input, bundle, recorder, chaos }));
	chaos?.stop();
	const mode = outcome.status === "fulfilled" ? "drain" : "cancel";
	const closeResult = await cannon.close({ mode, timeoutMs: 180_000 });
	if (outcome.status === "rejected") throw outcome.reason;
	return { result: outcome.value, closeResult, recorder, guard, chaos };
}

interface DriveInput extends SendPhaseInput {
	readonly bundle: CannonBundle;
	readonly recorder: RunRecorder;
	readonly chaos?: ChaosSchedule;
}

async function drive(input: DriveInput): Promise<Result> {
	const { bundle, recorder, plan } = input;
	await bundle.cannon.init();
	input.onFunded();
	await bundle.seed();
	console.log("\n─── Sending ───");
	input.chaos?.start();
	return bundle.cannon.fire({
		phases: plan.phases,
		amount: plan.mints,
		transaction: (context) => {
			const id = input.idBase + BigInt(context.iterationIndex);
			recorder.registerId(context.operationId, id);
			return { to: input.counter, data: encodeMint(id), value: 0n };
		},
	});
}

function settle<T>(task: Promise<T>): Promise<PromiseSettledResult<T>> {
	return task.then(
		(value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
		(reason: unknown): PromiseSettledResult<T> => ({ status: "rejected", reason }),
	);
}

function stopForSpendCap(cannon: ChainCannonBench): void {
	console.log("\n  !! --max-spend cap crossed: stopping new sends, draining in-flight operations");
	cannon.stop().catch(() => undefined);
}
