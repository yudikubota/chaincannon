import type { AdvancedChainCannonConfig } from "./advanced-config.js";
import { ConfigurationError } from "./error-config.js";
import type { TransactionPreparerOptions } from "./interfaces/transaction-preparer.js";
import { safeRpcLabel } from "./rpc-label.js";

type ConfigObject = Record<string, unknown>;

function invalid(field: string, reason: "missing" | "invalid" | "duplicate" = "invalid"): never {
	throw new ConfigurationError({ field, reason });
}

function object(value: unknown, field: string): ConfigObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
	return value as ConfigObject;
}

function integer(value: unknown, field: string, allowZero = false): void {
	if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) invalid(field);
}

function numericFields(
	value: ConfigObject,
	fields: readonly string[],
	allowZero: ReadonlySet<string> = new Set(),
): void {
	for (const field of fields)
		if (value[field] !== undefined) integer(value[field], field, allowZero.has(field));
}

function bigintAtLeast(value: unknown, field: string, minimum: bigint): void {
	if (value !== undefined && (typeof value !== "bigint" || value < minimum)) invalid(field);
}

function signer(value: unknown, field: string): string {
	const item = object(value, field);
	if (typeof item.address !== "string" || !/^0x[0-9a-f]{40}$/i.test(item.address))
		invalid(`${field}.address`);
	if (typeof item.sign !== "function") invalid(`${field}.sign`);
	return item.address.toLowerCase();
}

const HTTP_PROTOCOLS = ["http:", "https:"];
const CUSTOM_RPC_PROTOCOLS = [...HTTP_PROTOCOLS, "ws:", "wss:"];

// The default transport uses fetch; ws/wss are only valid with a custom components.rpc.
function rpcUrl(value: unknown, field: string, customRpc: boolean): void {
	if (typeof value !== "string") invalid(field);
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		invalid(field);
	}
	const allowed = customRpc ? CUSTOM_RPC_PROTOCOLS : HTTP_PROTOCOLS;
	if (!allowed.includes(parsed.protocol))
		throw new ConfigurationError({
			field,
			reason: "invalid",
			hint: customRpc
				? "only http, https, ws and wss JSON-RPC endpoints are supported"
				: "only http:// and https:// JSON-RPC endpoints are supported",
		});
	if (!parsed.username && !parsed.password) return;
	throw new ConfigurationError({
		field,
		reason: "invalid",
		hint: `${safeRpcLabel(value)} must not carry userinfo (user:pass@); put credentials in the URL path or query string instead`,
	});
}

function endpoint(value: unknown, index: number, customRpc: boolean): string {
	const field = `rpcEndpoints.${index}`;
	const item = object(value, field);
	if (typeof item.endpointId !== "string" || item.endpointId.trim() === "")
		invalid(`${field}.endpointId`);
	rpcUrl(item.url, `${field}.url`, customRpc);
	return item.endpointId;
}

function validateNested(input: ConfigObject): void {
	const retry =
		input.broadcastRetry === undefined ? undefined : object(input.broadcastRetry, "broadcastRetry");
	if (retry)
		numericFields(retry, ["maxInvocations", "timeoutMs", "initialBackoffMs", "maxBackoffMs"]);
	const replacement =
		input.replacement === undefined ? undefined : object(input.replacement, "replacement");
	if (replacement) {
		numericFields(
			replacement,
			["afterMs", "maxReplacements", "repairIntervalMs"],
			new Set(["maxReplacements"]),
		);
		bigintAtLeast(replacement.bumpBps, "replacement.bumpBps", 11_000n);
		bigintAtLeast(replacement.maxFeePerGasWei, "replacement.maxFeePerGasWei", 0n);
		bigintAtLeast(replacement.maxPriorityFeePerGasWei, "replacement.maxPriorityFeePerGasWei", 0n);
	}
	const estimateCache =
		input.estimateCache === undefined ? undefined : object(input.estimateCache, "estimateCache");
	if (estimateCache) numericFields(estimateCache, ["ttlMs", "maxEntries"]);
	if (estimateCache?.enabled !== undefined && typeof estimateCache.enabled !== "boolean")
		invalid("estimateCache.enabled");
}

function method(value: ConfigObject, name: string, field: string): void {
	if (typeof value[name] !== "function") invalid(`${field}.${name}`);
}

function optionalMethods(value: ConfigObject, names: readonly string[], field: string): void {
	for (const name of names)
		if (value[name] !== undefined && typeof value[name] !== "function") invalid(`${field}.${name}`);
}

function validateProtocols(config: ConfigObject): void {
	if (config.gasPolicy !== undefined)
		method(object(config.gasPolicy, "gasPolicy"), "evaluate", "gasPolicy");
	if (config.clock !== undefined) {
		const clock = object(config.clock, "clock");
		for (const name of ["now", "epochMs", "sleep"]) method(clock, name, "clock");
	}
	if (config.cancellation !== undefined)
		method(object(config.cancellation, "cancellation"), "create", "cancellation");
	if (config.components !== undefined)
		optionalMethods(
			object(config.components, "components"),
			["nonceLedger", "transactionStore", "admission", "rpc", "preparer", "broadcaster", "tracker"],
			"components",
		);
	if (config.controlHooks !== undefined) {
		if (!Array.isArray(config.controlHooks)) invalid("controlHooks");
		for (const [index, hook] of config.controlHooks.entries())
			optionalMethods(
				object(hook, `controlHooks.${index}`),
				["beforeSign", "beforeBroadcast", "onFundingRequired"],
				`controlHooks.${index}`,
			);
	}
}

/** Validate JavaScript callers before snapshotting signers or endpoint arrays. */
export function validateConfigInput(input: AdvancedChainCannonConfig): void {
	const config = object(input, "config");
	integer(config.chainId, "chainId");
	if (!Array.isArray(config.wallets) || config.wallets.length === 0) invalid("wallets", "missing");
	const addresses = config.wallets.map((item, index) => signer(item, `wallets.${index}`));
	if (config.treasury !== undefined) addresses.push(signer(config.treasury, "treasury"));
	if (new Set(addresses).size !== addresses.length) invalid("wallets", "duplicate");
	if (!Array.isArray(config.rpcEndpoints) || config.rpcEndpoints.length === 0)
		invalid("rpcEndpoints", "missing");
	const ids = config.rpcEndpoints.map((item, index) =>
		endpoint(
			item,
			index,
			typeof (config.components as ConfigObject | undefined)?.rpc === "function",
		),
	);
	if (new Set(ids).size !== ids.length) invalid("rpcEndpoints.endpointId", "duplicate");
	if (
		config.startupPending !== undefined &&
		config.startupPending !== "wait" &&
		config.startupPending !== "error"
	)
		invalid("startupPending");
	validateProtocols(config);
	if (config.diagnostic !== undefined && typeof config.diagnostic !== "function")
		invalid("diagnostic");
	const zeroAllowed = new Set(["maxQueuedSubmissions", "retentionTtlMs"]);
	const fields = [
		"trackingTimeoutMs",
		"waitTimeoutMs",
		"admissionTimeoutMs",
		"preparationTimeoutMs",
		"confirmations",
		"confirmationPollIntervalMs",
		"maxReceiptConcurrency",
		"rpcTimeoutMs",
		"rpcCooldownMs",
		"maxRpcCooldownMs",
		"rpcReadMaxAttempts",
		"maxInFlight",
		"maxTrackedOperations",
		"maxQueuedSubmissions",
		"maintenanceSlots",
		"retentionTtlMs",
		"retentionMaxEntries",
		"feeQuoteTtlMs",
	] as const;
	for (const key of fields)
		if (config[key] !== undefined) integer(config[key], key, zeroAllowed.has(key));
	bigintAtLeast(config.gasLimitMultiplierBps, "gasLimitMultiplierBps", 10_000n);
	bigintAtLeast(config.fallbackPriorityFeePerGasWei, "fallbackPriorityFeePerGasWei", 0n);
	validateNested(config);
}

export function validatePreparerOptions(options: TransactionPreparerOptions): void {
	const value = object(options, "preparer");
	const replacement = object(value.replacement, "replacement");
	const estimateCache = object(value.estimateCache, "estimateCache");
	integer(replacement.afterMs, "replacement.afterMs");
	integer(replacement.maxReplacements, "replacement.maxReplacements", true);
	integer(replacement.repairIntervalMs, "replacement.repairIntervalMs");
	integer(value.feeQuoteTtlMs, "feeQuoteTtlMs");
	integer(estimateCache.ttlMs, "estimateCache.ttlMs");
	integer(estimateCache.maxEntries, "estimateCache.maxEntries");
	if (typeof estimateCache.enabled !== "boolean") invalid("estimateCache.enabled");
	if (replacement.bumpBps === undefined) invalid("replacement.bumpBps", "missing");
	if (value.gasLimitMultiplierBps === undefined) invalid("gasLimitMultiplierBps", "missing");
	bigintAtLeast(replacement.bumpBps, "replacement.bumpBps", 11_000n);
	bigintAtLeast(replacement.maxFeePerGasWei, "replacement.maxFeePerGasWei", 0n);
	bigintAtLeast(replacement.maxPriorityFeePerGasWei, "replacement.maxPriorityFeePerGasWei", 0n);
	bigintAtLeast(value.gasLimitMultiplierBps, "gasLimitMultiplierBps", 10_000n);
	bigintAtLeast(value.fallbackPriorityFeePerGasWei, "fallbackPriorityFeePerGasWei", 0n);
	method(object(value.clock, "clock"), "now", "clock");
	method(object(value.rpc, "rpc"), "read", "rpc");
	if (value.gasPolicy !== undefined)
		method(object(value.gasPolicy, "gasPolicy"), "evaluate", "gasPolicy");
}
