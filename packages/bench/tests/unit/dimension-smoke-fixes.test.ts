import { describe, expect, it } from "vitest";
import { lowWalletMints } from "../../benchmarks/dimension/preflight.js";
import { safeFailureDetail } from "../../benchmarks/dimension/recorder.js";
import { checkSuccessRate } from "../../benchmarks/dimension/success-rate.js";

describe("checkSuccessRate", () => {
	const base = { plannedMints: 100, operationsCreated: 100, cutBySpendCap: false };

	it("fails a run where nothing confirmed", () => {
		expect(checkSuccessRate({ ...base, confirmed: 0 }).status).toBe("FAIL");
	});

	it("passes at 99 percent and fails just below", () => {
		expect(checkSuccessRate({ ...base, confirmed: 99 }).status).toBe("PASS");
		expect(checkSuccessRate({ ...base, confirmed: 98 }).status).toBe("FAIL");
	});

	it("applies a lower threshold passed as minSuccessBps", () => {
		expect(checkSuccessRate({ ...base, confirmed: 95, minSuccessBps: 9_500n }).status).toBe("PASS");
		expect(checkSuccessRate({ ...base, confirmed: 94, minSuccessBps: 9_500n }).status).toBe("FAIL");
	});

	it("counts operations that were never created against the run", () => {
		const check = checkSuccessRate({ ...base, operationsCreated: 97, confirmed: 97 });
		expect(check.status).toBe("FAIL");
		expect(check.detail).toContain("neverCreated=3");
	});

	it("only expects the created operations when the spend cap cut the run", () => {
		const cut = { plannedMints: 100, operationsCreated: 40, cutBySpendCap: true };
		expect(checkSuccessRate({ ...cut, confirmed: 40 }).status).toBe("PASS");
		expect(checkSuccessRate({ ...cut, confirmed: 30 }).status).toBe("FAIL");
	});
});

describe("safeFailureDetail", () => {
	it("keeps plain identifiers", () => {
		expect(
			safeFailureDetail("SubmissionFailedError/signing/validation", {
				name: "ComponentFailure",
				message: "x",
				code: "INVALID_TRANSACTION:maxPriorityFeePerGas:mismatch",
			}),
		).toBe(
			"SubmissionFailedError/signing/validation [ComponentFailure INVALID_TRANSACTION:maxPriorityFeePerGas:mismatch]",
		);
	});

	it("drops codes and names that could carry upstream text", () => {
		const detail = safeFailureDetail("kind", {
			name: "https://secret.example/key",
			message: "x",
			code: "see https://secret.example/key",
		});
		expect(detail).toBe("kind [UnknownCause]");
	});

	it("returns the kind alone without a cause", () => {
		expect(safeFailureDetail("kind", undefined)).toBe("kind");
	});
});

describe("lowWalletMints", () => {
	it("funds half the wallet's share, capped at 20", () => {
		expect(lowWalletMints(30n)).toBe(15n);
		expect(lowWalletMints(10n)).toBe(5n);
		expect(lowWalletMints(200n)).toBe(20n);
	});

	it("never goes below one mint", () => {
		expect(lowWalletMints(1n)).toBe(1n);
		expect(lowWalletMints(0n)).toBe(1n);
	});
});
