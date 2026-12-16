import { ReliabilityError } from "./error-base.js";
import type { SanitizedCause } from "./lifecycle-types.js";

export type RpcFailureKind = "timeout" | "transport" | "malformed" | "rejected";

export interface RpcRequestFailure {
	readonly kind: RpcFailureKind;
	readonly method: string;
	readonly endpointId: string;
	readonly endpointLabel: string;
	readonly possibleExposure: boolean;
	readonly rpcCode?: number;
	readonly cause?: SanitizedCause;
}

export class RpcRequestError extends ReliabilityError {
	constructor(readonly details: RpcRequestFailure) {
		super(
			"RpcRequestError",
			"RPC_REQUEST_FAILED",
			"rpc",
			`RPC ${details.kind} failure`,
			details.cause,
		);
	}
}
