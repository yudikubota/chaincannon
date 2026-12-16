import type { ChainCannon, WalletSigner } from "../../src/index.js";
import { SubmissionFailedError, TransactionRevertedError } from "../../src/index.js";

export interface NonceSnapshot {
	readonly wallet: string;
	readonly latest: number;
	readonly pending: number;
}

export interface SmokeSummary {
	readonly endpointIds: readonly string[];
	attempted: number;
	sent: number;
	confirmed: number;
	unknown: number;
	failed: number;
	/** Failure counts keyed by error class, stage and category; never messages. */
	failureKinds: Record<string, number>;
	p50LatencyMs: number | null;
	p95LatencyMs: number | null;
	noncesBefore: readonly NonceSnapshot[];
	noncesAfter: readonly NonceSnapshot[];
	unresolvedAtClose: number;
	code: "SMOKE_OK" | "SMOKE_PREFLIGHT_FAILED" | "SMOKE_NONCE_READ_FAILED" | "SMOKE_CLOSE_FAILED";
}

export interface SmokeRun {
	readonly session: Pick<ChainCannon, "send" | "waitForConfirmation" | "close">;
	readonly wallets: readonly WalletSigner[];
	readonly txCount: number;
	readonly endpointIds: readonly string[];
	readonly now: () => number;
	readonly checkNetwork: () => Promise<void>;
	readonly readNonces: () => Promise<readonly NonceSnapshot[]>;
}

export function emptySmokeSummary(endpointIds: readonly string[] = []): SmokeSummary {
	return {
		endpointIds,
		attempted: 0,
		sent: 0,
		confirmed: 0,
		unknown: 0,
		failed: 0,
		failureKinds: {},
		p50LatencyMs: null,
		p95LatencyMs: null,
		noncesBefore: [],
		noncesAfter: [],
		unresolvedAtClose: 0,
		code: "SMOKE_OK",
	};
}

function percentile(samples: readonly number[], ratio: number): number | null {
	if (samples.length === 0) return null;
	return samples[Math.ceil(samples.length * ratio) - 1];
}

function failureKind(error: unknown): string {
	if (!(error instanceof Error)) return "non-error";
	const fields = error as Error & { stage?: string; category?: string; reason?: string };
	const cause = error.cause instanceof Error ? error.cause.name : "none";
	return [error.name, fields.stage, fields.category ?? fields.reason, cause]
		.filter(Boolean)
		.join("/");
}

async function submitOne(
	input: SmokeRun,
	index: number,
	result: SmokeSummary,
): Promise<number | undefined> {
	const wallet = input.wallets[index % input.wallets.length];
	const started = input.now();
	result.attempted++;
	try {
		const ref = await input.session.send(
			{ to: wallet.address, value: 0n, gas: 21_000n },
			{ wallet: wallet.address },
		);
		result.sent++;
		await input.session.waitForConfirmation(ref);
		result.confirmed++;
		return Math.max(0, input.now() - started);
	} catch (error) {
		if (error instanceof SubmissionFailedError || error instanceof TransactionRevertedError)
			result.failed++;
		else result.unknown++;
		const kind = failureKind(error);
		result.failureKinds[kind] = (result.failureKinds[kind] ?? 0) + 1;
		return undefined;
	}
}

export async function runSmoke(input: SmokeRun): Promise<SmokeSummary> {
	const result = emptySmokeSummary(input.endpointIds);
	const latencies: number[] = [];
	let verified = false;
	try {
		await input.checkNetwork();
		result.noncesBefore = await input.readNonces();
		verified = true;
		for (let index = 0; index < input.txCount; index++) {
			const latency = await submitOne(input, index, result);
			if (latency !== undefined) latencies.push(latency);
		}
	} catch {
		result.code = "SMOKE_PREFLIGHT_FAILED";
	} finally {
		await closeSession(input, result);
	}
	if (verified) await readFinalNonces(input, result);
	latencies.sort((left, right) => left - right);
	result.p50LatencyMs = percentile(latencies, 0.5);
	result.p95LatencyMs = percentile(latencies, 0.95);
	return result;
}

async function closeSession(input: SmokeRun, result: SmokeSummary): Promise<void> {
	try {
		const closed = await input.session.close({ mode: "cancel", timeoutMs: 5_000 });
		result.unresolvedAtClose = closed.unresolved.length;
		if (!closed.complete || closed.cleanupErrors.length > 0) result.code = "SMOKE_CLOSE_FAILED";
	} catch {
		result.code = "SMOKE_CLOSE_FAILED";
	}
}

async function readFinalNonces(input: SmokeRun, result: SmokeSummary): Promise<void> {
	try {
		result.noncesAfter = await input.readNonces();
	} catch {
		result.code = "SMOKE_NONCE_READ_FAILED";
	}
}
