import { describe, expect, it } from "vitest";
import { InvalidTransactionError, SubmissionFailedError } from "../../src/error-classes.js";
import { RpcRequestError } from "../../src/error-rpc.js";
import { safeCause } from "../../src/lifecycle/async-control.js";
import { failureCode } from "../../src/lifecycle/failure-code.js";

describe("failureCode", () => {
	it("names the invalid field and reason", () => {
		const error = new InvalidTransactionError({
			field: "maxPriorityFeePerGas",
			reason: "mismatch",
		});
		expect(failureCode(error)).toBe("INVALID_TRANSACTION:maxPriorityFeePerGas:mismatch");
	});

	it("reports RPC kind, method and numeric code without upstream text", () => {
		const error = new RpcRequestError({
			kind: "rejected",
			method: "eth_estimateGas",
			endpointId: "a",
			endpointLabel: "rpc",
			possibleExposure: false,
			rpcCode: 26,
			cause: { name: "RpcResponseError", message: "https://secret.example/key" },
		});
		expect(failureCode(error)).toBe("RPC_REQUEST_FAILED:rejected:eth_estimateGas:26");
	});

	it("unwraps the original cause of a submission failure", () => {
		const inner = new InvalidTransactionError({ field: "gas", reason: "mismatch" });
		const outer = new SubmissionFailedError(
			{
				operationId: "op",
				outcome: "not-submitted",
				stage: "signing",
				category: "validation",
				message: "x",
			},
			inner,
		);
		expect(safeCause(outer)).toEqual({
			name: "ComponentFailure",
			message: "Component operation failed",
			code: "INVALID_TRANSACTION:gas:mismatch",
		});
	});

	it("omits the code for untyped errors", () => {
		expect(safeCause(new Error("https://secret.example"))).toEqual({
			name: "ComponentFailure",
			message: "Component operation failed",
		});
	});
});
