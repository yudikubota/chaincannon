import { describe, expect, it } from "vitest";
import type { AdvancedChainCannonConfig, AdvancedTransactionLogEntry } from "../../src/advanced.js";
import type {
	BeforeSignInput,
	BroadcastCheckpoint,
	ChainCannonConfig,
	CloseContext,
	ControlHooks,
	FeeQuote,
	FundingDecision,
	FundingRequest,
	GasEvaluation,
	GasPolicy,
	MaintenanceSubmission,
	OperationControl,
	PluginCleanup,
	PluginContext,
	PreparedIntent,
	PreparedTransaction,
	RecoveryRecord,
	SignedAttempt,
	SignTransactionInput,
	TransactionLogEntry,
	WalletSigner,
} from "../../src/index.js";

type Assert<T extends true> = T;
export type RootConfigIsLean = Assert<
	Extract<keyof ChainCannonConfig, "clock" | "cancellation" | "components"> extends never
		? true
		: false
>;
export type AdvancedConfigInjects = Assert<
	"components" extends keyof AdvancedChainCannonConfig ? true : false
>;
export type RootLogHasNoRun = Assert<"runId" extends keyof TransactionLogEntry ? false : true>;
export type AdvancedLogHasRun = Assert<
	"runId" extends keyof AdvancedTransactionLogEntry ? true : false
>;
export type PublicClockNames = Assert<
	Extract<keyof FeeQuote, "quotedAtMs" | "expiresAtMs"> extends never ? true : false
>;
export type RootContractInputs = [
	BeforeSignInput,
	BroadcastCheckpoint,
	CloseContext,
	ControlHooks,
	FundingDecision,
	FundingRequest,
	GasEvaluation,
	MaintenanceSubmission,
	OperationControl,
	PluginCleanup,
	PluginContext,
	PreparedIntent,
	PreparedTransaction,
	RecoveryRecord,
	SignTransactionInput,
	SignedAttempt,
	WalletSigner,
];

const policy: GasPolicy = {
	evaluate(input: GasEvaluation) {
		const quote: FeeQuote = input.quote;
		return quote.expiresAtEpochMs >= quote.quotedAtEpochMs
			? { action: "approve" }
			: { action: "reject", reason: "expired" };
	},
};

describe("root public contract type imports", () => {
	it("supports a policy implemented entirely with root types", () => {
		expect(policy.evaluate).toBeTypeOf("function");
	});
});
