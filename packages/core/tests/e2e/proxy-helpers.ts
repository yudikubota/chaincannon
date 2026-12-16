import { createServer, type Server } from "node:http";
import type { SubmissionRef, TransactionRequest, WalletSigner } from "../../src/index.js";
import { createCannon, E2EFailureError, nonce, until } from "./helpers.js";

export interface RpcProxy {
	url: string;
	methods: string[];
	broadcastHashes: string[];
	heldNonceReads: number;
	pendingInitializationReads(wallet: string): number;
	releaseHeldNonce(): void;
	stop(): Promise<void>;
}

export async function concurrentFirstUse(
	url: string,
	wallet: WalletSigner,
	tx: TransactionRequest,
): Promise<{
	settled: PromiseSettledResult<SubmissionRef>[];
	distinct: number;
	pendingNonce: number;
	pendingInitializationReads: number;
}> {
	const proxy = await startRpcProxy(url, "stale-second-nonce");
	const cannon = createCannon([proxy.url, `${proxy.url}/secondary`], [wallet]);
	const submitted = new Set<string>();
	cannon.on("submitted", (event) => {
		submitted.add(event.hash);
	});
	try {
		const sends = Promise.allSettled([cannon.send(tx), cannon.send(tx)]);
		await until(() => proxy.heldNonceReads === 1 || submitted.size === 2, 3_000);
		await until(() => submitted.size >= 1, 3_000);
		proxy.releaseHeldNonce();
		const settled = await sends;
		return {
			settled,
			distinct: submitted.size,
			pendingNonce: await nonce(url, wallet.address, "pending"),
			pendingInitializationReads: proxy.pendingInitializationReads(wallet.address),
		};
	} finally {
		proxy.releaseHeldNonce();
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
		await proxy.stop();
	}
}

export type ProxyFault = "none" | "ambiguous-first-broadcast" | "stale-second-nonce";

export async function startRpcProxy(
	upstream: string,
	fault: ProxyFault = "none",
): Promise<RpcProxy> {
	const methods: string[] = [];
	const broadcastHashes: string[] = [];
	const pendingNonceReads = new Map<string, number>();
	let rawBroadcasts = 0;
	let heldNonceReads = 0;
	let releaseNonce: () => void = () => {};
	const nonceGate = new Promise<void>((resolve) => {
		releaseNonce = resolve;
	});
	let stopped = false;

	const server: Server = createServer(async (request, response) => {
		try {
			let raw = "";
			for await (const chunk of request) raw += String(chunk);
			const call = JSON.parse(raw) as { method: string; params?: unknown[] };
			methods.push(call.method);
			const address =
				call.method === "eth_getTransactionCount" && call.params?.[1] === "pending"
					? String(call.params[0]).toLowerCase()
					: undefined;
			const thisNonceRead = address ? (pendingNonceReads.get(address) ?? 0) + 1 : 0;
			if (address) pendingNonceReads.set(address, thisNonceRead);
			const upstreamResponse = await fetch(upstream, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: raw,
			});
			const body = await upstreamResponse.text();
			if (call.method === "eth_sendRawTransaction") {
				rawBroadcasts++;
				const parsed = JSON.parse(body) as { result?: string };
				if (parsed.result) broadcastHashes.push(parsed.result);
				if (fault === "ambiguous-first-broadcast" && rawBroadcasts === 1) return;
			}
			if (fault === "stale-second-nonce" && thisNonceRead === 2) {
				heldNonceReads++;
				await nonceGate;
			}
			if (!response.destroyed) {
				response.writeHead(upstreamResponse.status, { "content-type": "application/json" });
				response.end(body);
			}
		} catch (error) {
			if (!response.destroyed) {
				response.writeHead(502);
				response.end(String(error));
			}
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new E2EFailureError("Proxy has no TCP port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		methods,
		broadcastHashes,
		pendingInitializationReads: (wallet) => pendingNonceReads.get(wallet.toLowerCase()) ?? 0,
		get heldNonceReads() {
			return heldNonceReads;
		},
		releaseHeldNonce: releaseNonce,
		stop: async () => {
			if (stopped) return;
			stopped = true;
			releaseNonce();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
