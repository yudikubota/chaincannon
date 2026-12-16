const OWNED = new WeakSet<object>();

/**
 * Deep-copies plain data into frozen ledger-owned objects. Already-owned values are shared,
 * so retained inputs and returned snapshots can never alias mutable caller objects.
 */
export function ownedCopy<T>(value: T): T {
	if (typeof value !== "object" || value === null) return value;
	if (OWNED.has(value)) return value;
	const copy = Array.isArray(value) ? value.map(ownedCopy) : copyRecord(value);
	Object.freeze(copy);
	OWNED.add(copy);
	return copy as T;
}

function copyRecord(value: object): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(value)) copy[key] = ownedCopy(field);
	return copy;
}
