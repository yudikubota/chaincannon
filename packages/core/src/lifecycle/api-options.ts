import { randomUUID } from "node:crypto";
import { ConfigurationError } from "../error-config.js";
import type { SendAndWaitOptions, SendOptions, WaitOptions } from "../interfaces/lifecycle-api.js";
import type { CloseOptions } from "../lifecycle-types.js";

function invalid(field: string): never {
	throw new ConfigurationError({ field, reason: "invalid" });
}

function optionsObject(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
	return value as Record<string, unknown>;
}

function positiveInteger(value: unknown, field: string, allowZero = false): void {
	if (value === undefined) return;
	if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) invalid(field);
}

function signal(value: unknown): void {
	if (value === undefined) return;
	if (
		!value ||
		typeof value !== "object" ||
		!("aborted" in value) ||
		typeof value.aborted !== "boolean" ||
		!("addEventListener" in value) ||
		typeof value.addEventListener !== "function" ||
		!("removeEventListener" in value) ||
		typeof value.removeEventListener !== "function"
	)
		invalid("signal");
}

export function operationIdFor(options: unknown): string {
	if (!options || typeof options !== "object" || !("operationId" in options)) return randomUUID();
	const id = options.operationId;
	return typeof id === "string" && id.length > 0 && !id.startsWith("lookup:") ? id : randomUUID();
}

export function validateSendOptions(options: SendOptions): void {
	const value = optionsObject(options, "sendOptions");
	if (
		value.operationId !== undefined &&
		(typeof value.operationId !== "string" ||
			value.operationId.length === 0 ||
			value.operationId.startsWith("lookup:"))
	)
		invalid("operationId");
	if (
		value.wallet !== undefined &&
		(typeof value.wallet !== "string" || !/^0x[0-9a-f]{40}$/i.test(value.wallet))
	)
		invalid("wallet");
	positiveInteger(value.admissionTimeoutMs, "admissionTimeoutMs");
	signal(value.signal);
}

export function validateSendAndWaitOptions(options: SendAndWaitOptions): void {
	validateSendOptions(options);
	positiveInteger(options.waitTimeoutMs, "waitTimeoutMs");
}

export function validateWaitOptions(options: WaitOptions): void {
	const value = optionsObject(options, "waitOptions");
	positiveInteger(value.timeoutMs, "timeoutMs");
	signal(value.signal);
}

export function validateCloseOptions(options: CloseOptions): void {
	const value = optionsObject(options, "closeOptions");
	positiveInteger(value.timeoutMs, "timeoutMs", true);
	if (value.mode !== undefined && value.mode !== "drain" && value.mode !== "cancel")
		invalid("mode");
}
