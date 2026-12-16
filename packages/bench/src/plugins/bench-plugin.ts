import type { ProgressSnapshot } from "../types.js";

export interface BenchPluginContext {
	observeProgress(observer: (snapshot: ProgressSnapshot) => void | Promise<void>): () => void;
}

export interface BenchPlugin<T = unknown> {
	readonly kind: "bench";
	setup(context: BenchPluginContext, options?: T): void | (() => void | Promise<void>);
}
