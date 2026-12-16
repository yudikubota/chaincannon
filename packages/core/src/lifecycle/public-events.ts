import type {
	AdvancedFinalReceiptEvent,
	AdvancedLifecycleEventMap,
	AdvancedLifecycleObserver,
	AdvancedTransactionLogEntry,
} from "../advanced-lifecycle-events.js";
import type {
	FinalReceiptEvent,
	LifecycleEventMap,
	LifecycleObserver,
	TransactionLogEntry,
} from "../lifecycle-events.js";

export function publicLogEntry(entry: AdvancedTransactionLogEntry): TransactionLogEntry {
	const { runId: _runId, ...value } = entry;
	return Object.freeze(value);
}
export function publicFinalEvent(event: AdvancedFinalReceiptEvent): FinalReceiptEvent {
	const { runId: _runId, ...value } = event;
	return Object.freeze(value);
}
export function publicEvent<K extends keyof LifecycleEventMap>(
	_key: K,
	event: AdvancedLifecycleEventMap[K],
): LifecycleEventMap[K] {
	if ("entry" in event)
		return Object.freeze({
			...event,
			entry: publicLogEntry(event.entry),
		}) as unknown as LifecycleEventMap[K];
	if ("runId" in event) {
		const { runId: _runId, ...value } = event;
		return Object.freeze(value) as unknown as LifecycleEventMap[K];
	}
	return event;
}
export function publicObserver<K extends keyof LifecycleEventMap>(
	key: K,
	observer: LifecycleObserver<K>,
): AdvancedLifecycleObserver<K> {
	return (event) => observer(publicEvent(key, event));
}
interface ObserverSource {
	on<K extends keyof AdvancedLifecycleEventMap>(
		key: K,
		observer: AdvancedLifecycleObserver<K>,
	): unknown;
	off<K extends keyof AdvancedLifecycleEventMap>(
		key: K,
		observer: AdvancedLifecycleObserver<K>,
	): unknown;
}
interface Registration {
	readonly original: object;
	readonly remove: () => void;
}
export class PublicObservers {
	private readonly registrations = new Map<keyof LifecycleEventMap, Registration[]>();
	constructor(private readonly source: ObserverSource) {}
	on<K extends keyof LifecycleEventMap>(key: K, observer: LifecycleObserver<K>): void {
		const entries = this.registrations.get(key) ?? [];
		if (entries.some((entry) => entry.original === observer)) return;
		const wrapped = publicObserver(key, observer);
		this.source.on(key, wrapped);
		entries.push({ original: observer, remove: () => this.source.off(key, wrapped) });
		this.registrations.set(key, entries);
	}
	off<K extends keyof LifecycleEventMap>(key: K, observer: LifecycleObserver<K>): void {
		const entries = this.registrations.get(key);
		const index = entries?.findIndex((entry) => entry.original === observer) ?? -1;
		if (!entries || index < 0) return;
		entries.splice(index, 1)[0]?.remove();
		if (entries.length === 0) this.registrations.delete(key);
	}
	clear(): void {
		for (const entries of this.registrations.values()) for (const entry of entries) entry.remove();
		this.registrations.clear();
	}
}
