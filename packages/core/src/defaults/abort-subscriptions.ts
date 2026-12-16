type AbortListener = () => void;

interface AbortSubscriptions {
	readonly listeners: Set<AbortListener>;
	readonly notify: AbortListener;
}

const subscriptions = new WeakMap<AbortSignal, AbortSubscriptions>();

export function subscribeToAbort(signal: AbortSignal, listener: AbortListener): () => void {
	let group = subscriptions.get(signal);
	if (!group) {
		const listeners = new Set<AbortListener>();
		const notify = () => {
			for (const callback of listeners) callback();
		};
		group = { listeners, notify };
		subscriptions.set(signal, group);
		signal.addEventListener("abort", notify, { once: true });
	}
	const { listeners, notify } = group;
	listeners.add(listener);
	return () => {
		if (!listeners.delete(listener) || listeners.size > 0) return;
		signal.removeEventListener("abort", notify);
		subscriptions.delete(signal);
	};
}
