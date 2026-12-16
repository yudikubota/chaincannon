import { randomUUID } from "node:crypto";
import { InvalidTransactionError, SubmissionFailedError } from "../error-classes.js";
import type { WalletQuoteRefreshTicket } from "../interfaces/admission-controller.js";
import type { SendOptions, TransactionFactory } from "../interfaces/lifecycle-api.js";
import type { InternalSignedAttempt, SubmissionRef } from "../lifecycle-types.js";
import { acquire } from "./async-control.js";
import { applyBroadcastResult, broadcastAttempt, checkpoint } from "./broadcast.js";
import type { Runtime } from "./operation.js";
import { Operation, terminal } from "./operation.js";
import { claimOperationId } from "./operation-ids.js";
import { fundOperation, settleFundingPause } from "./plugins.js";
import { reserveAndSign } from "./send-reservation.js";
import { failCleanup, failOperation } from "./settle-failure.js";

export interface StartOperation {
	runtime: Runtime;
	factory: TransactionFactory;
	options: SendOptions;
	runId?: string;
	kind: "execution" | "maintenance";
}
export async function startOperation(input: StartOperation): Promise<SubmissionRef> {
	const { runtime, options } = input;
	const operationId = options.operationId ?? randomUUID();
	if (operationId.startsWith("lookup:"))
		throw new InvalidTransactionError({ field: "operationId", reason: "invalid" });
	const releaseId = claimOperationId(runtime, operationId);
	let op: Operation;
	try {
		op = await createOperation(input, operationId);
	} finally {
		releaseId();
	}
	const task = runSubmission(runtime, op, input.factory).catch((error) =>
		op.serialize(async () => failCleanup(op, error)),
	);
	op.trackTask(task);
	return op.submitted.promise;
}

// 1. Admission reserves active/tracked capacity before any asynchronous preparation.
async function createOperation(input: StartOperation, operationId: string): Promise<Operation> {
	const { runtime, options, kind } = input;
	if (runtime.closing || runtime.sealed) throw notSubmitted(operationId);
	const parent = options.signal
		? AbortSignal.any([runtime.root.signal, options.signal])
		: runtime.root.signal;
	const admissionScope = runtime.cancellation.create({
		parentSignal: parent,
		deadlineMs:
			runtime.clock.now() + (options.admissionTimeoutMs ?? runtime.config.admissionTimeoutMs),
	});
	const wallet = kind === "maintenance" ? runtime.config.treasury?.address : options.wallet;
	if (kind === "maintenance" && !wallet) {
		admissionScope.dispose();
		throw new InvalidTransactionError({ field: "treasury", reason: "missing" });
	}
	let lease: Awaited<ReturnType<Runtime["admission"]["admit"]>>;
	try {
		lease = await acquire({
			work: runtime.admission.admit({
				operationId,
				kind,
				wallet: wallet ? { chainId: runtime.config.chainId, address: wallet } : undefined,
				control: admissionScope.control,
			}),
			control: admissionScope.control,
			stage: "admission",
			release: (item) => item.release(),
			report: (error) => runtime.observers.report(error, "admission"),
		});
	} catch (error) {
		if (runtime.closing || runtime.sealed) throw notSubmitted(operationId);
		throw error;
	} finally {
		admissionScope.dispose();
	}
	if (runtime.sealed) {
		lease.release();
		throw notSubmitted(operationId);
	}
	let op: Operation | undefined;
	try {
		op = new Operation({ runtime, id: operationId, lease, parentSignal: parent });
		runtime.store.create({ operationId, wallet: lease.wallet, runId: input.runId });
	} catch (error) {
		op?.scope.dispose();
		lease.release();
		throw error;
	}
	runtime.operations.set(operationId, op);
	return op;
}
export function notSubmitted(operationId: string): SubmissionFailedError {
	return new SubmissionFailedError({
		operationId,
		outcome: "not-submitted",
		stage: "admission",
		category: "shutdown",
		message: "Lifecycle is closing",
	});
}

export async function runSubmission(
	runtime: Runtime,
	op: Operation,
	factory: TransactionFactory,
): Promise<void> {
	try {
		await prepareAndBroadcast(runtime, op, factory);
	} catch (error) {
		const record = runtime.store.get({ operationId: op.id });
		if (!runtime.sealed && record && !terminal(record) && !record.submitted)
			await op.serialize(() => failOperation(runtime, op, error));
	} finally {
		op.working = false;
		settleFundingPause(runtime, op);
		op.releaseGate();
		op.scope.dispose();
	}
}
async function prepareAndBroadcast(
	runtime: Runtime,
	op: Operation,
	factory: TransactionFactory,
): Promise<void> {
	op.ensureLive();
	let request = await op.wait(
		Promise.resolve(
			factory({ operationId: op.id, wallet: op.lease.wallet, control: op.scope.control }),
		),
	);
	for (const hook of runtime.plugins.hooks) {
		op.ensureLive();
		if (hook.beforeSign)
			request = await op.wait(
				hook.beforeSign({
					operationId: op.id,
					wallet: op.lease.wallet,
					request,
					control: op.scope.control,
				}),
			);
	}
	if ("nonce" in request || "chainId" in request)
		throw new InvalidTransactionError({ field: "nonce/chainId", reason: "unsupported" });
	op.request = Object.freeze({
		...request,
		fees: request.fees && Object.freeze({ ...request.fees }),
	});
	// 2. Quote outside the gate; the helper completes steps 3–5.
	const attempt = await prepareInitial(runtime, op);
	// 6. Persist an immutable checkpoint before exposure.
	await checkpoint(runtime, op, attempt);
	op.ensureLive();
	// 7. Broadcast and funding use independent deadlines.
	let result = await sendAttempt(runtime, op, attempt);
	if (
		result.outcome === "definitively-rejected" &&
		result.rejection.code === "insufficient-funds" &&
		op.lease.kind !== "maintenance"
	) {
		const funded = await op.withScope(
			{ stage: "tracking", timeoutMs: runtime.config.trackingTimeoutMs },
			() => fundOperation(runtime, op),
		);
		if (funded) result = await sendAttempt(runtime, op, attempt, "repair");
	}
	await applyBroadcastResult(runtime, op, result);
}
/** `gas` keeps the operation's own fee-independent estimate across requotes. */
interface QuoteTurn {
	ticket?: WalletQuoteRefreshTicket;
	gas?: bigint;
}
async function prepareInitial(runtime: Runtime, op: Operation): Promise<InternalSignedAttempt> {
	const turn: QuoteTurn = {};
	try {
		return await quoteLoop(runtime, op, turn);
	} finally {
		turn.ticket?.cancel();
	}
}
async function quoteLoop(
	runtime: Runtime,
	op: Operation,
	turn: QuoteTurn,
): Promise<InternalSignedAttempt> {
	while (true) {
		const attempt = await prepareQuote(runtime, op, turn);
		if (attempt) return attempt;
	}
}
async function prepareQuote(
	runtime: Runtime,
	op: Operation,
	turn: QuoteTurn,
): Promise<InternalSignedAttempt | undefined> {
	op.ensureLive();
	const request = op.request ?? { to: op.lease.wallet.address };
	const quote = runtime.preparer.quote({
		operationId: op.id,
		wallet: op.lease.wallet,
		request: turn.gas === undefined ? request : { ...request, gas: turn.gas },
		control: op.scope.control,
	});
	const quoted = await op.wait(boundQuoteTurn(runtime, turn, quote));
	op.ensureLive();
	op.patch({ state: { phase: "prepared", quoted }, intent: quoted.intent });
	turn.gas = quoted.proposedGas ?? quoted.intent.gas;
	await enterQuoteTurn(runtime, op, turn);
	if (quoted.quote.expiresAtMs <= runtime.clock.now()) {
		yieldQuoteTurn(op, turn);
		return undefined;
	}
	const attempt = await reserveAndSign(runtime, op, quoted);
	if (!attempt) yieldQuoteTurn(op, turn);
	return attempt;
}
/** A refresh slower than one quote lifetime (e.g. a policy defer) gives up its queue position. */
async function boundQuoteTurn<T>(runtime: Runtime, turn: QuoteTurn, quote: Promise<T>): Promise<T> {
	const ticket = turn.ticket;
	if (!ticket) return quote;
	const settled = new AbortController();
	void runtime.clock
		.sleep({ durationMs: runtime.config.feeQuoteTtlMs, signal: settled.signal })
		.then(
			() => {
				if (turn.ticket !== ticket) return;
				ticket.cancel();
				turn.ticket = undefined;
			},
			() => {},
		);
	try {
		return await quote;
	} finally {
		settled.abort();
	}
}
async function enterQuoteTurn(runtime: Runtime, op: Operation, turn: QuoteTurn): Promise<void> {
	if (!turn.ticket) return enterGate(runtime, op, "initial");
	op.gate = await acquire({
		work: turn.ticket.reacquire(op.scope.control),
		control: op.scope.control,
		stage: "admission",
		release: (gate) => gate.release(),
		report: (error) => runtime.observers.report(error, "late-gate"),
	});
	turn.ticket = undefined;
	op.ensureLive();
}
function yieldQuoteTurn(op: Operation, turn: QuoteTurn): void {
	if (!op.gate) throw new InvalidTransactionError({ field: "gate", reason: "missing" });
	turn.ticket = op.gate.yieldForQuoteRefresh();
	op.gate = undefined;
}
export async function enterGate(
	runtime: Runtime,
	op: Operation,
	purpose: "initial" | "repair" | "replacement",
): Promise<void> {
	op.ensureLive();
	op.gate = await acquire({
		work: runtime.admission.enterWallet({ lease: op.lease, purpose, control: op.scope.control }),
		control: op.scope.control,
		stage: "admission",
		release: (gate) => gate.release(),
		report: (error) => runtime.observers.report(error, "late-gate"),
	});
	op.ensureLive();
}

async function sendAttempt(
	runtime: Runtime,
	op: Operation,
	attempt: InternalSignedAttempt,
	purpose: "initial" | "repair" = "initial",
) {
	return op.withScope(
		{ stage: "broadcast", timeoutMs: runtime.config.broadcastRetry.timeoutMs },
		async () => {
			if (!op.gate) await enterGate(runtime, op, purpose);
			return broadcastAttempt(runtime, op, attempt);
		},
	);
}
