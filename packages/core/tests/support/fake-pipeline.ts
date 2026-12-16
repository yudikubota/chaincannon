import type { Address } from "viem";
import { vi } from "vitest";
import type { AdmissionController } from "../../src/interfaces/admission-controller.js";
import type { BroadcastEngine } from "../../src/interfaces/broadcast-engine.js";
import type { CancellationFactory } from "../../src/interfaces/cancellation.js";
import type { ConfirmationTracker } from "../../src/interfaces/confirmation-tracker.js";
import type {
	TransactionPreparer,
	WalletSigner,
} from "../../src/interfaces/transaction-preparer.js";
import { FakeContractError } from "./fake-errors.js";

function unconfigured(method: string): never {
	throw new FakeContractError(method);
}

export function createAdmissionControllerFake(
	overrides: Partial<AdmissionController> = {},
): AdmissionController {
	return {
		admit: vi.fn<AdmissionController["admit"]>(
			overrides.admit ?? (async () => unconfigured("admission.admit")),
		),
		enterWallet: vi.fn<AdmissionController["enterWallet"]>(
			overrides.enterWallet ?? (async () => unconfigured("admission.enterWallet")),
		),
		pause: vi.fn<AdmissionController["pause"]>(
			overrides.pause ?? (() => unconfigured("admission.pause")),
		),
		resume: vi.fn<AdmissionController["resume"]>(
			overrides.resume ?? (() => unconfigured("admission.resume")),
		),
		beginClose: vi.fn<AdmissionController["beginClose"]>(
			overrides.beginClose ?? (() => unconfigured("admission.beginClose")),
		),
		stats: vi.fn<AdmissionController["stats"]>(
			overrides.stats ?? (() => unconfigured("admission.stats")),
		),
	};
}

export function createTransactionPreparerFake(
	overrides: Partial<TransactionPreparer> = {},
): TransactionPreparer {
	return {
		quote: vi.fn<TransactionPreparer["quote"]>(
			overrides.quote ?? (async () => unconfigured("preparer.quote")),
		),
		prepare: vi.fn<TransactionPreparer["prepare"]>(
			overrides.prepare ?? (async () => unconfigured("preparer.prepare")),
		),
		prepareReplacement: vi.fn<TransactionPreparer["prepareReplacement"]>(
			overrides.prepareReplacement ?? (async () => unconfigured("preparer.prepareReplacement")),
		),
		invalidateFees: vi.fn<TransactionPreparer["invalidateFees"]>(
			overrides.invalidateFees ?? (() => {}),
		),
	};
}

export function createBroadcastEngineFake(
	overrides: Partial<BroadcastEngine> = {},
): BroadcastEngine {
	return {
		broadcast: vi.fn<BroadcastEngine["broadcast"]>(
			overrides.broadcast ?? (async () => unconfigured("broadcast.broadcast")),
		),
	};
}

export function createConfirmationTrackerFake(
	overrides: Partial<ConfirmationTracker> = {},
): ConfirmationTracker {
	return {
		start: vi.fn<ConfirmationTracker["start"]>(
			overrides.start ?? (() => unconfigured("tracker.start")),
		),
		track: vi.fn<ConfirmationTracker["track"]>(
			overrides.track ?? (() => unconfigured("tracker.track")),
		),
		untrack: vi.fn<ConfirmationTracker["untrack"]>(
			overrides.untrack ?? (() => unconfigured("tracker.untrack")),
		),
		stop: vi.fn<ConfirmationTracker["stop"]>(
			overrides.stop ?? (async () => unconfigured("tracker.stop")),
		),
	};
}

export function createCancellationFactoryFake(
	overrides: Partial<CancellationFactory> = {},
): CancellationFactory {
	return {
		create: vi.fn<CancellationFactory["create"]>(
			overrides.create ?? (() => unconfigured("cancellation.create")),
		),
	};
}

export function createWalletSignerFake(
	address: Address,
	overrides: Partial<WalletSigner> = {},
): WalletSigner {
	return {
		address,
		sign: vi.fn<WalletSigner["sign"]>(overrides.sign ?? (async () => unconfigured("signer.sign"))),
	};
}
