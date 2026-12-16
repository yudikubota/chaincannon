/** Serializes synchronous mutations for one wallet; callers never await RPC inside `run`. */
export class NonceMutationQueue {
	private tail: Promise<void> = Promise.resolve();

	run<T>(mutation: () => T): Promise<T> {
		const result = this.tail.then(mutation);
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}
