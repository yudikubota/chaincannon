import { InvalidTransactionError, SubmissionFailedError } from "../error-classes.js";
import { ConfigurationError } from "../error-config.js";
import { RpcRequestError } from "../error-rpc.js";

/**
 * Diagnostic code for typed library errors, built only from static identifiers
 * (error code, field, reason, RPC method and numeric code), never upstream text.
 */
export function failureCode(error: unknown): string | undefined {
	if (error instanceof SubmissionFailedError && error.cause !== undefined)
		return failureCode(error.cause) ?? error.code;
	if (error instanceof InvalidTransactionError)
		return `${error.code}:${error.details.field}:${error.details.reason}`;
	if (error instanceof ConfigurationError)
		return `${error.code}:${error.details.field}:${error.details.reason}`;
	if (error instanceof RpcRequestError) {
		const { kind, method, rpcCode } = error.details;
		return `${error.code}:${kind}:${method}${rpcCode === undefined ? "" : `:${rpcCode}`}`;
	}
	return undefined;
}
