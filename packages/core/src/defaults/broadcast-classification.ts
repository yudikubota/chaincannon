import type { BroadcastEvidence, RejectionCode } from "../rpc-types.js";

export type BroadcastAction =
	| "accepted"
	| "probe-retry"
	| "probe-conflict"
	| "probe-underpriced"
	| "nonce-too-high"
	| "nonce-conflict"
	| "definitive-rejection"
	| "retry-elsewhere";

const REJECTION_ACTIONS: Record<RejectionCode, BroadcastAction> = {
	"nonce-too-low": "probe-conflict",
	"nonce-too-high": "nonce-too-high",
	"replacement-underpriced": "probe-underpriced",
	"gas-underpriced": "definitive-rejection",
	"intrinsic-gas": "definitive-rejection",
	"insufficient-funds": "definitive-rejection",
	"invalid-transaction": "definitive-rejection",
	"unsupported-method": "retry-elsewhere",
};

/** One action per docs/design/reliability.md §3 response-table row. */
export function classify(evidence: BroadcastEvidence): BroadcastAction {
	if (evidence.kind === "accepted") return "accepted";
	if (evidence.kind === "unknown") return "probe-retry";
	return REJECTION_ACTIONS[evidence.rejection.code];
}
