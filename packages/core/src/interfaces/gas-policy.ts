import type { PreparedIntent, PreparedTransaction, ResolvedFees } from "../lifecycle-types.js";
import type { FeeQuote } from "../public-lifecycle-types.js";
import type { OperationControl } from "./cancellation.js";

export interface GasEvaluation {
	readonly operationId: string;
	readonly phase: "initial" | "replacement";
	readonly proposed: PreparedIntent | PreparedTransaction;
	readonly quote: FeeQuote;
	readonly executionFeeBoundWei: bigint;
	readonly control: OperationControl;
}

export type GasPolicyDecision =
	| { readonly action: "approve"; readonly fees?: ResolvedFees; readonly gas?: bigint }
	| { readonly action: "reject"; readonly reason: string }
	| { readonly action: "defer"; readonly waitMs: number; readonly reason: string };

export interface GasSettlement {
	readonly operationId: string;
	readonly gasUsed: bigint;
	readonly effectiveGasPrice: bigint;
}

export interface GasPolicy {
	evaluate(input: GasEvaluation): GasPolicyDecision | Promise<GasPolicyDecision>;
	onConfirmed?(input: GasSettlement): void | Promise<void>;
}

export interface MaxGasOptions {
	readonly maxGas?: bigint;
	readonly maxFeePerGasWei?: bigint;
	/** gasLimit × feeCap only; excludes value, Base L1 data fees, and operator fees. docs/design/reliability.md §4. */
	readonly maxExecutionFeeWei?: bigint;
}
