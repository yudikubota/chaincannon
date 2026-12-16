import { vi } from "vitest";
import type { NonceLedger } from "../../src/interfaces/nonce-ledger.js";
import type { TransactionStore } from "../../src/interfaces/transaction-store.js";
import { FakeContractError } from "./fake-errors.js";

function unconfigured(method: string): never {
	throw new FakeContractError(method);
}

/** Every method is a typed spy; callers opt into only the behavior a test needs. */
export function createNonceLedgerFake(overrides: Partial<NonceLedger> = {}): NonceLedger {
	return {
		initialize: vi.fn<NonceLedger["initialize"]>(
			overrides.initialize ?? (async () => unconfigured("ledger.initialize")),
		),
		reserve: vi.fn<NonceLedger["reserve"]>(
			overrides.reserve ?? (async () => unconfigured("ledger.reserve")),
		),
		commit: vi.fn<NonceLedger["commit"]>(
			overrides.commit ?? (async () => unconfigured("ledger.commit")),
		),
		recordBroadcastResult: vi.fn<NonceLedger["recordBroadcastResult"]>(
			overrides.recordBroadcastResult ?? (async () => unconfigured("ledger.recordBroadcastResult")),
		),
		releaseUnbroadcast: vi.fn<NonceLedger["releaseUnbroadcast"]>(
			overrides.releaseUnbroadcast ?? (async () => unconfigured("ledger.releaseUnbroadcast")),
		),
		reconcile: vi.fn<NonceLedger["reconcile"]>(
			overrides.reconcile ?? (async () => unconfigured("ledger.reconcile")),
		),
		markIncluded: vi.fn<NonceLedger["markIncluded"]>(
			overrides.markIncluded ?? (async () => unconfigured("ledger.markIncluded")),
		),
		reopen: vi.fn<NonceLedger["reopen"]>(
			overrides.reopen ?? (async () => unconfigured("ledger.reopen")),
		),
		settle: vi.fn<NonceLedger["settle"]>(
			overrides.settle ?? (async () => unconfigured("ledger.settle")),
		),
		quarantine: vi.fn<NonceLedger["quarantine"]>(
			overrides.quarantine ?? (async () => unconfigured("ledger.quarantine")),
		),
		snapshot: vi.fn<NonceLedger["snapshot"]>(
			overrides.snapshot ?? (() => unconfigured("ledger.snapshot")),
		),
	};
}

export function createTransactionStoreFake(
	overrides: Partial<TransactionStore> = {},
): TransactionStore {
	return {
		create: vi.fn<TransactionStore["create"]>(
			overrides.create ?? (() => unconfigured("store.create")),
		),
		get: vi.fn<TransactionStore["get"]>(overrides.get ?? (() => unconfigured("store.get"))),
		findByHash: vi.fn<TransactionStore["findByHash"]>(
			overrides.findByHash ?? (() => unconfigured("store.findByHash")),
		),
		transition: vi.fn<TransactionStore["transition"]>(
			overrides.transition ?? (() => unconfigured("store.transition")),
		),
		waitForChange: vi.fn<TransactionStore["waitForChange"]>(
			overrides.waitForChange ?? (async () => unconfigured("store.waitForChange")),
		),
		exportUnresolved: vi.fn<TransactionStore["exportUnresolved"]>(
			overrides.exportUnresolved ?? (() => unconfigured("store.exportUnresolved")),
		),
		prune: vi.fn<TransactionStore["prune"]>(overrides.prune ?? (() => unconfigured("store.prune"))),
		stats: vi.fn<TransactionStore["stats"]>(overrides.stats ?? (() => unconfigured("store.stats"))),
	};
}
