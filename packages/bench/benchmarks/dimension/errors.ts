// Messages here never include RPC URLs, keys, or upstream error text.

abstract class DimensionError extends Error {}

export class DimensionConfigError extends DimensionError {
	override readonly name = "DimensionConfigError";
	constructor(readonly field: string) {
		super(`Invalid dimension option: ${field}`);
	}
}

export class MainnetGuardError extends DimensionError {
	override readonly name = "MainnetGuardError";
	constructor(readonly missing: "--mainnet" | "--max-spend") {
		super(`Mainnet run refused: ${missing} is required`);
	}
}

export class ChainIdMismatchError extends DimensionError {
	override readonly name = "ChainIdMismatchError";
	constructor(
		readonly endpointId: string,
		readonly expected: number,
		readonly actual: number,
	) {
		super(`Endpoint ${endpointId} reports chainId ${actual}, expected ${expected}`);
	}
}

export class InsufficientTreasuryError extends DimensionError {
	override readonly name = "InsufficientTreasuryError";
	constructor(
		readonly balanceWei: bigint,
		readonly requiredWei: bigint,
	) {
		super(`Treasury balance ${balanceWei} wei is below the required ${requiredWei} wei`);
	}
}

export class SpendCapTooLowError extends DimensionError {
	override readonly name = "SpendCapTooLowError";
	constructor(
		readonly capWei: bigint,
		readonly estimateWei: bigint,
	) {
		super(`--max-spend ${capWei} wei is below the estimated cost ${estimateWei} wei`);
	}
}

export class RpcReadError extends DimensionError {
	override readonly name = "RpcReadError";
	constructor(
		readonly method: string,
		readonly endpointIds: readonly string[],
		readonly causeNames: readonly string[],
	) {
		super(`${method} failed on endpoints [${endpointIds.join(", ")}] (${causeNames.join(", ")})`);
	}
}

export class RpcRejectedError extends DimensionError {
	override readonly name = "RpcRejectedError";
	constructor(
		readonly method: string,
		readonly rpcCode: number | undefined,
	) {
		super(`RPC rejected ${method} (code ${rpcCode ?? "n/a"})`);
	}
}

export class MalformedRpcResponseError extends DimensionError {
	override readonly name = "MalformedRpcResponseError";
	constructor(readonly method: string) {
		super(`Malformed RPC response for ${method}`);
	}
}

export class ContractArtifactError extends DimensionError {
	override readonly name = "ContractArtifactError";
	constructor(readonly reason: "forge-failed" | "empty-bytecode") {
		super(`Could not build SoakMintCounter bytecode: ${reason}`);
	}
}

export class ContractDeployError extends DimensionError {
	override readonly name = "ContractDeployError";
	constructor(readonly reason: "reverted" | "no-address" | "no-code-at-address") {
		super(`Counter contract unavailable: ${reason}`);
	}
}

export class FundingFailedError extends DimensionError {
	override readonly name = "FundingFailedError";
	constructor(readonly failed: number) {
		super(`${failed} wallet top-up(s) failed`);
	}
}

export class ChaosProxyError extends DimensionError {
	override readonly name = "ChaosProxyError";
	constructor(readonly reason: "no-address") {
		super(`Chaos proxy failed to start: ${reason}`);
	}
}

export class VerificationScanError extends DimensionError {
	override readonly name = "VerificationScanError";
	constructor(readonly reason: "range-too-small" | "malformed-log") {
		super(`Log scan failed: ${reason}`);
	}
}

/** Name-only rendering that is safe to print: untrusted messages may embed endpoint URLs. */
export function safeErrorSummary(error: unknown): string {
	if (!(error instanceof Error)) return "UnknownError";
	if (error instanceof DimensionError) return `${error.name}: ${error.message}`;
	return process.env.DIMENSION_DEBUG ? debugErrorChain(error) : error.name;
}

/** DIMENSION_DEBUG=1: class names and messages down the cause chain, URLs redacted. */
function debugErrorChain(error: Error): string {
	const parts: string[] = [];
	for (let current: unknown = error; current instanceof Error && parts.length < 5; current = current.cause) {
		const message = current.message.replace(/(https?|wss?):\/\/\S+/g, "<url>").split("\n").slice(0, 3).join(" | ");
		parts.push(`${current.name}: ${message}`);
	}
	return parts.join(" <- ");
}
