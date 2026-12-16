import { DEFAULT_CLOSE_TIMEOUT_MS } from "../defaults-constants.js";
import {
	OperationCancelledError,
	OperationNotFoundError,
	SubmissionFailedError,
	SubmissionUnknownError,
} from "../error-classes.js";
import type { CancellationFactory } from "../interfaces/cancellation.js";
import type { Clock } from "../interfaces/clock.js";
import type { CloseContext } from "../interfaces/lifecycle-hooks.js";
import type { CleanupFailure, CloseOptions } from "../lifecycle-types.js";
import type { CloseResult } from "../public-lifecycle-types.js";
import { deferred, guarded, safeCause } from "./async-control.js";
import type { ConfirmationWaits } from "./confirmation-waits.js";
import type { Runtime } from "./operation.js";
import { exposed, reference, terminal } from "./operation.js";
import type { PluginRegistry } from "./plugins.js";
import { publicRecovery } from "./public-time.js";
import { failOperation, quarantine } from "./settle-failure.js";

export interface ShutdownInput {
	runtime?: Runtime;
	waits?: ConfirmationWaits;
	plugins: PluginRegistry;
	clock: Clock;
	cancellation: CancellationFactory;
	options: CloseOptions;
	onClosing: (context: CloseContext) => Promise<void>;
	loop?: Promise<void>;
}
export async function shutdown(input: ShutdownInput): Promise<CloseResult> {
	const scope = input.cancellation.create({
		deadlineMs: input.clock.now() + (input.options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS),
	});
	const context = { mode: input.options.mode ?? ("drain" as const), control: scope.control };
	const errors: CleanupFailure[] = [];
	const runtime = input.runtime;
	if (runtime && context.mode === "cancel") seal(runtime, input.waits);
	await cleanup({
		component: "onClosing",
		action: () => input.onClosing(context),
		context,
		errors,
	});
	if (runtime && context.mode === "drain") await drain(runtime, context);
	if (runtime) {
		seal(runtime, input.waits);
		await settleUnfinished(runtime, context, errors);
		await cleanup({
			component: "operation-tasks",
			action: async () => {
				while (runtime.tasks.size > 0 && !context.control.signal.aborted)
					await Promise.allSettled([...runtime.tasks]);
			},
			context,
			errors,
		});
		await cleanup({
			component: "tracker",
			action: () => runtime.tracker.stop(context.control),
			context,
			errors,
		});
		if (input.loop)
			await cleanup({
				component: "maintenance-loop",
				action: () => input.loop ?? Promise.resolve(),
				context,
				errors,
			});
	}
	input.plugins.disposing = true;
	for (const action of [...input.plugins.cleanups].reverse())
		await cleanup({ component: "plugin", action: () => action(context), context, errors });
	if (runtime)
		await cleanup({
			component: "rpc",
			action: () => runtime.rpc.close(context.control),
			context,
			errors,
		});
	if (runtime) runtime.closed = true;
	const unresolved =
		runtime?.store.exportUnresolved({}).map((item) => {
			const record = runtime.store.get({ operationId: item.ref.operationId });
			if (!record) throw new OperationNotFoundError({ operationId: item.ref.operationId });
			return publicRecovery(record, runtime.timeAnchor);
		}) ?? [];
	scope.dispose();
	return {
		complete: unresolved.length === 0 && errors.length === 0,
		unresolved,
		cleanupErrors: errors,
	};
}
function seal(runtime: Runtime, waits?: ConfirmationWaits): void {
	runtime.sealed = true;
	runtime.root.abort(new OperationCancelledError({ stage: "broadcast", reason: "shutdown" }));
	waits?.close();
}
async function drain(runtime: Runtime, context: CloseContext): Promise<void> {
	while (
		(runtime.operations.size > 0 || runtime.tasks.size > 0) &&
		!context.control.signal.aborted
	) {
		const progress = runtime.progress;
		try {
			await guarded(progress.promise, context.control);
		} catch {
			return;
		}
		if (runtime.progress === progress) runtime.progress = deferred();
	}
}
async function settleUnfinished(
	runtime: Runtime,
	context: CloseContext,
	errors: CleanupFailure[],
): Promise<void> {
	for (const op of runtime.operations.values()) {
		const record = op.record();
		if (!exposed(record))
			op.submitted.reject(
				new SubmissionFailedError({
					operationId: op.id,
					outcome: "not-submitted",
					stage: op.lastStage,
					category: "shutdown",
					message: "Closed before exposure",
				}),
			);
		else
			op.submitted.reject(
				new SubmissionUnknownError({
					outcome: "unknown",
					ref: reference(record),
					reason: "shutdown",
				}),
			);
		const action = () =>
			op.serialize(async () => {
				const current = op.record();
				if (terminal(current)) return;
				if (exposed(current) && !op.cleanupOnly) await quarantine(runtime, op, "shutdown");
				else await failOperation(runtime, op, undefined, "shutdown");
			});
		await cleanup({ component: `operation:${op.id}`, action, context, errors });
	}
}
interface CleanupInput {
	component: string;
	action: () => void | Promise<void>;
	context: CloseContext;
	errors: CleanupFailure[];
}
async function cleanup(input: CleanupInput): Promise<void> {
	try {
		await guarded(Promise.resolve(input.action()), input.context.control);
	} catch (error) {
		input.errors.push({ component: input.component, cause: safeCause(error) });
	}
}
