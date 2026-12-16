import { SubmissionUnknownError, TransactionRevertedError } from "../error-classes.js";
import type { WalletPause } from "../interfaces/admission-controller.js";
import type { SanitizedCause, SubmissionRef } from "../lifecycle-types.js";
import type { Runtime } from "./operation.js";

interface FundingWatch {
	readonly ref: SubmissionRef;
	readonly pauses: Map<string, WalletPause>;
}
interface FundingWatches {
	readonly jobs: Map<string, FundingWatch>;
	closed: boolean;
}
const watches = new WeakMap<Runtime, FundingWatches>();
/** operationId -> lease IDs whose funding pause is still held. */
const fundingOwners = new WeakMap<Runtime, Map<string, Set<string>>>();

export function holdFundingPause(runtime: Runtime, pause: WalletPause): void {
	const owners = fundingOwners.get(runtime) ?? new Map<string, Set<string>>();
	fundingOwners.set(runtime, owners);
	const leases = owners.get(pause.operationId) ?? new Set<string>();
	owners.set(pause.operationId, leases.add(pause.leaseId));
	runtime.admission.pause(pause);
}

export function resumeFunding(runtime: Runtime, pause: WalletPause): void {
	const owners = fundingOwners.get(runtime);
	const leases = owners?.get(pause.operationId);
	leases?.delete(pause.leaseId);
	if (leases?.size === 0) owners?.delete(pause.operationId);
	if (!runtime.sealed) runtime.admission.resume(pause);
}

/** True while an earlier use of this ID still owns a funding pause or pending funding decision. */
export function ownsFundingPause(runtime: Runtime, operationId: string): boolean {
	return fundingOwners.get(runtime)?.has(operationId) ?? false;
}

/** Lifts `pause` once `ref` settles, found by store or receipt lookup, or after trackingTimeoutMs. */
export function watchFunding(runtime: Runtime, pause: WalletPause, ref: SubmissionRef): void {
	if (runtime.sealed) return;
	const state = watchState(runtime);
	if (state.closed) return;
	const key = `${ref.chainId}:${ref.wallet.toLowerCase()}:${ref.nonce}:${ref.operationId}`;
	let job = state.jobs.get(key);
	if (!job) {
		job = { ref, pauses: new Map() };
		state.jobs.set(key, job);
		track(runtime, state, key);
	}
	job.pauses.set(`${pause.operationId}:${pause.leaseId}`, pause);
}

function track(runtime: Runtime, state: FundingWatches, key: string): void {
	const job = state.jobs.get(key);
	const waits = runtime.waits;
	if (!job || !waits) {
		settle(runtime, state, key);
		return;
	}
	void waits
		.wait(job.ref, { timeoutMs: runtime.config.trackingTimeoutMs })
		.then(
			() => settle(runtime, state, key),
			(error: unknown) => expire(runtime, state, key, error),
		)
		.catch((error: unknown) => runtime.observers.report(error, "funding"));
}

/** A reverted transfer settles quietly; a timeout expires; any other lookup error is a watch failure. */
function expire(runtime: Runtime, state: FundingWatches, key: string, error: unknown): void {
	if (runtime.sealed || state.closed) return;
	const job = state.jobs.get(key);
	settle(runtime, state, key);
	if (!job || error instanceof TransactionRevertedError) return;
	const operationId = job.ref.operationId;
	if (error instanceof SubmissionUnknownError && error.reason === "wait-timeout") {
		runtime.observers.report(error, "funding", { operationId, reason: "funding-unknown-expired" });
		return;
	}
	runtime.observers.report(error, "funding", {
		operationId,
		reason: "funding-watch-failed",
		cause: lookupFailure(error),
	});
}

/** Name and code only: lookup error messages can carry RPC URLs. */
function lookupFailure(error: unknown): SanitizedCause {
	const name = error instanceof Error ? error.name : "UnknownError";
	const code = error instanceof Object && "code" in error ? error.code : undefined;
	const message = "Funding watch lookup failed";
	if (typeof code === "string" || typeof code === "number") return { name, message, code };
	return { name, message };
}

function watchState(runtime: Runtime): FundingWatches {
	const existing = watches.get(runtime);
	if (existing) return existing;
	const state: FundingWatches = { jobs: new Map(), closed: false };
	watches.set(runtime, state);
	runtime.plugins.cleanups.push(() => {
		state.closed = true;
		state.jobs.clear();
	});
	return state;
}

function settle(runtime: Runtime, state: FundingWatches, key: string): void {
	const job = state.jobs.get(key);
	if (!job) return;
	state.jobs.delete(key);
	for (const pause of job.pauses.values()) resumeFunding(runtime, pause);
}
