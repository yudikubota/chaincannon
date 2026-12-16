/** Maps with at most `limit` calls in flight, preserving input order; free tiers 429 on wide bursts. */
export async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index] as T, index);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	return results;
}

/** Settled variant of mapLimit for best-effort work such as sweeps. */
export function mapLimitSettled<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	return mapLimit(items, limit, (item, index) =>
		task(item, index).then(
			(value): PromiseSettledResult<R> => ({ status: "fulfilled", value }),
			(reason: unknown): PromiseSettledResult<R> => ({ status: "rejected", reason }),
		),
	);
}
