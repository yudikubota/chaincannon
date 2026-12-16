import type { CancellationFactory } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { ConfirmationObservation } from "../interfaces/confirmation-tracker.js";
import type { LifecycleHooks } from "../interfaces/lifecycle-hooks.js";
import { deferred } from "./async-control.js";
import type { ObserverHub } from "./observers.js";
import type { Operation, Runtime } from "./operation.js";
import type { PluginRegistry } from "./plugins.js";
import { clockTimeAnchor } from "./public-time.js";
import type { ResolvedConfig } from "./setup.js";
import { createComponents, type InitializationResources } from "./setup.js";

interface BuildInput {
	readonly config: ResolvedConfig;
	readonly clock: Clock;
	readonly cancellation: CancellationFactory;
	readonly plugins: PluginRegistry;
	readonly observers: ObserverHub;
	readonly hooks: LifecycleHooks;
	readonly resources: InitializationResources;
	readonly observe: (event: ConfirmationObservation) => Promise<void>;
}

export function buildRuntime(input: BuildInput): Runtime {
	const base = {
		config: input.config,
		clock: input.clock,
		cancellation: input.cancellation,
		plugins: input.plugins,
		observers: input.observers,
		hooks: input.hooks,
		root: new AbortController(),
		operations: new Map<string, Operation>(),
		tasks: new Set<Promise<unknown>>(),
		sealed: false,
		closed: false,
		closing: false,
		progress: deferred<void>(),
		timeAnchor: clockTimeAnchor(input.clock),
	};
	return Object.assign(base, createComponents(base, input.observe, input.resources));
}

export async function rollbackInitialization(input: {
	readonly runtime?: Runtime;
	readonly clock: Clock;
	readonly cancellation: CancellationFactory;
	readonly config: ResolvedConfig;
	readonly resources: InitializationResources;
}): Promise<void> {
	const { runtime } = input;
	if (runtime) {
		runtime.sealed = true;
		runtime.root.abort();
	}
	const scope = input.cancellation.create({
		deadlineMs: input.clock.now() + input.config.rpcTimeoutMs,
	});
	try {
		await input.resources.rollback(scope.control);
	} finally {
		scope.dispose();
	}
}
