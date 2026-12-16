import type { Hash } from "viem";
import type { Clock } from "../interfaces/clock.js";
import type { RpcExecutor } from "../interfaces/rpc-executor.js";
import type { InternalInclusionEvidence, InternalSignedAttempt } from "../lifecycle-types.js";
import type {
	BroadcastInput,
	RpcHealthSnapshot,
	RpcReadResult,
	RpcRouting,
	RpcTransaction,
} from "../rpc-types.js";

const PROBE_PASS_TIMEOUT_MS = 5_000;
const PROBE_READ_TIMEOUT_MS = 2_000;

export interface ProbeResult {
	readonly hash: Hash;
	readonly inclusion?: InternalInclusionEvidence;
}

interface ProbeContext {
	readonly rpc: RpcExecutor;
	readonly clock: Clock;
	readonly attempt: InternalSignedAttempt;
	readonly routing: RpcRouting;
	readonly signal: AbortSignal;
	readonly deadlineMs: number;
}

function matchesTransaction(transaction: RpcTransaction, attempt: InternalSignedAttempt): boolean {
	const expected = attempt.transaction;
	return (
		transaction.hash.toLowerCase() === attempt.hash.toLowerCase() &&
		transaction.chainId === expected.chainId &&
		transaction.from.toLowerCase() === expected.address.toLowerCase() &&
		transaction.nonce === expected.nonce &&
		transaction.to.toLowerCase() === expected.to.toLowerCase() &&
		transaction.input.toLowerCase() === expected.data.toLowerCase() &&
		transaction.value === expected.value
	);
}

function readControl(context: ProbeContext) {
	return {
		signal: context.signal,
		deadlineMs: Math.min(context.deadlineMs, context.clock.now() + PROBE_READ_TIMEOUT_MS),
	};
}

async function readReceipt(
	context: ProbeContext,
): Promise<RpcReadResult<"eth_getTransactionReceipt"> | undefined> {
	if (context.clock.now() >= context.deadlineMs) return undefined;
	try {
		return await context.rpc.read({
			method: "eth_getTransactionReceipt",
			params: [context.attempt.hash],
			routing: context.routing,
			control: readControl(context),
		});
	} catch {
		return undefined;
	}
}

async function readBlock(
	context: ProbeContext,
	blockNumber: number,
): Promise<RpcReadResult<"eth_getBlockByNumber"> | undefined> {
	if (context.clock.now() >= context.deadlineMs) return undefined;
	try {
		return await context.rpc.read({
			method: "eth_getBlockByNumber",
			params: [blockNumber],
			routing: context.routing,
			control: readControl(context),
		});
	} catch {
		return undefined;
	}
}

async function probeReceipt(context: ProbeContext): Promise<ProbeResult | undefined> {
	const receipt = await readReceipt(context);
	if (receipt?.value?.transactionHash.toLowerCase() !== context.attempt.hash.toLowerCase())
		return undefined;
	const block = await readBlock(context, receipt.value.blockNumber);
	if (block?.value?.hash.toLowerCase() !== receipt.value.blockHash.toLowerCase()) {
		return { hash: context.attempt.hash };
	}
	return {
		hash: context.attempt.hash,
		inclusion: {
			endpointId: receipt.endpointId,
			endpointLabel: receipt.endpointLabel,
			receipt: receipt.value,
			blockTimestampSeconds: block.value.timestampSeconds,
			observedAtMs: context.clock.now(),
		},
	};
}

async function probeTransaction(context: ProbeContext): Promise<ProbeResult | undefined> {
	if (context.clock.now() >= context.deadlineMs) return undefined;
	try {
		const transaction = await context.rpc.read({
			method: "eth_getTransactionByHash",
			params: [context.attempt.hash],
			routing: context.routing,
			control: readControl(context),
		});
		if (transaction.value && matchesTransaction(transaction.value, context.attempt)) {
			return { hash: context.attempt.hash };
		}
	} catch {
		// A failed read leaves the outcome unresolved.
	}
	return undefined;
}

/** Null lookups never prove non-submission. docs/design/reliability.md §3. */
export async function probeKnownHashes(
	input: BroadcastInput,
	rpc: RpcExecutor,
	clock: Clock,
	deadlineMs: number,
	failedEndpointId?: string,
): Promise<ProbeResult | undefined> {
	const health = rpc.health();
	const targets = health.filter(
		(endpoint) =>
			endpoint.state === "eligible" ||
			(endpoint.endpointId === failedEndpointId && endpoint.state === "cooldown"),
	);
	targets.sort(
		(a, b) => Number(b.endpointId === failedEndpointId) - Number(a.endpointId === failedEndpointId),
	);
	const attempts = [...input.family];
	if (!attempts.some((attempt) => attempt.hash === input.attempt.hash))
		attempts.push(input.attempt);
	const remainingMs = Math.max(0, deadlineMs - clock.now());
	const probeDeadlineMs = Math.min(
		deadlineMs,
		clock.now() + Math.min(PROBE_PASS_TIMEOUT_MS, remainingMs / 2),
	);
	const contexts = [...probeTargets(attempts, targets)].map(
		({ attempt, endpoint }): ProbeContext => ({
			rpc,
			clock,
			attempt,
			routing: {
				chainId: input.ref.chainId,
				wallet: input.ref.wallet,
				excludeEndpointIds: health
					.filter((candidate) => candidate.endpointId !== endpoint.endpointId)
					.map((candidate) => candidate.endpointId),
			},
			signal: input.control.signal,
			deadlineMs: probeDeadlineMs,
		}),
	);
	// A pending first hash must not hide a mined receipt on a later family hash.
	for (const probe of [probeReceipt, probeTransaction]) {
		const found = await probeContexts(contexts, probe);
		if (found) return found;
	}
	return undefined;
}

async function probeContexts(
	contexts: readonly ProbeContext[],
	probe: (context: ProbeContext) => Promise<ProbeResult | undefined>,
): Promise<ProbeResult | undefined> {
	for (const context of contexts) {
		if (context.signal.aborted || context.clock.now() >= context.deadlineMs) return undefined;
		const found = await probe(context);
		if (found) return found;
	}
	return undefined;
}

function* probeTargets(
	attempts: readonly InternalSignedAttempt[],
	targets: readonly RpcHealthSnapshot[],
) {
	for (const attempt of attempts) {
		for (const endpoint of targets) yield { attempt, endpoint };
	}
}
