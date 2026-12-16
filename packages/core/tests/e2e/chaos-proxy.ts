import { createServer, type ServerResponse } from "node:http";
import { E2EFailureError } from "./helpers.js";

/** Fault shapes from docs/design/provider-health.md §7. */
export type ChaosMode = "healthy" | "503-window" | "blackhole-window" | "429-after-first-send";

export interface ChaosProxy {
	readonly url: string;
	readonly mode: ChaosMode;
	/** Turns a windowed fault on or off; ignored by the other modes. */
	active: boolean;
	/** Requests answered with a real upstream result since the last mark. */
	readonly servedSinceMark: number;
	readonly acceptedSends: number;
	readonly rejectedSends: number;
	mark(): void;
	stop(): Promise<void>;
}

/** A local JSON-RPC proxy in front of anvil that injects one fault shape. */
export async function startChaosProxy(upstream: string, mode: ChaosMode): Promise<ChaosProxy> {
	const held = new Set<ServerResponse>();
	const state = { active: false, served: 0, accepted: 0, rejected: 0, sends: 0 };
	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += String(chunk);
		const call = JSON.parse(raw) as { method: string };
		const isSend = call.method === "eth_sendRawTransaction";
		if (mode === "503-window" && state.active) return respond(response, 503, "<html>down</html>");
		if (mode === "blackhole-window" && state.active) {
			held.add(response);
			return;
		}
		if (mode === "429-after-first-send" && isSend && state.sends++ > 0) {
			state.rejected++;
			return respond(response, 429, "");
		}
		const upstreamResponse = await fetch(upstream, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: raw,
		});
		const body = await upstreamResponse.text();
		state.served++;
		if (isSend && body.includes('"result"')) state.accepted++;
		respond(response, upstreamResponse.status, body);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new E2EFailureError("Proxy has no TCP port");
	const releaseHeld = () => {
		for (const response of held) response.destroy();
		held.clear();
	};
	return {
		url: `http://127.0.0.1:${address.port}`,
		mode,
		get active() {
			return state.active;
		},
		set active(value: boolean) {
			state.active = value;
			if (!value) releaseHeld();
		},
		get servedSinceMark() {
			return state.served;
		},
		get acceptedSends() {
			return state.accepted;
		},
		get rejectedSends() {
			return state.rejected;
		},
		mark: () => {
			state.served = 0;
		},
		stop: async () => {
			releaseHeld();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function respond(response: ServerResponse, status: number, body: string): void {
	if (response.destroyed) return;
	response.writeHead(status, { "content-type": "application/json" });
	response.end(body);
}
