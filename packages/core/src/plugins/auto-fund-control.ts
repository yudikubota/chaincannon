import { cancellationError } from "../defaults/cancellation-utils.js";
import type { OperationControl } from "../interfaces/cancellation.js";

export interface LinkedFundingControl {
	readonly control: OperationControl;
	dispose(): void;
}

export function fundingControl(
	source: OperationControl,
	shutdown: AbortSignal,
): LinkedFundingControl {
	const controller = new AbortController();
	const signals = [source.signal, shutdown];
	const onAbort = () => {
		const aborted = signals.find((signal) => signal.aborted);
		if (aborted) controller.abort(cancellationError(aborted, "preparation"));
	};
	for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
	onAbort();
	return {
		control: { signal: controller.signal, deadlineMs: source.deadlineMs },
		dispose: () => {
			for (const signal of signals) signal.removeEventListener("abort", onAbort);
		},
	};
}
