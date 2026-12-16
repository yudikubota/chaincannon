import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { ChaosProxyError } from "./errors.js";

export type ProxyMode = "pass" | "503" | "blackhole";

export interface ProxyStats {
	readonly passed: number;
	readonly rejected503: number;
	readonly hung: number;
	readonly upstreamFailures: number;
}

const UPSTREAM_TIMEOUT_MS = 30_000;

/** Loopback JSON-RPC forwarder whose behavior can be switched mid-run. */
export class ChaosProxy {
	private mode: ProxyMode = "pass";
	private passed = 0;
	private rejected503 = 0;
	private hung = 0;
	private upstreamFailures = 0;
	private readonly held = new Set<ServerResponse>();

	private constructor(
		private readonly server: Server,
		private readonly upstreamUrl: string,
		readonly url: string,
	) {}

	static async start(upstreamUrl: string): Promise<ChaosProxy> {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as AddressInfo | string | null;
		if (!address || typeof address === "string") throw new ChaosProxyError("no-address");
		const proxy = new ChaosProxy(server, upstreamUrl, `http://127.0.0.1:${address.port}`);
		server.on("request", (req, res) => void proxy.handle(req, res));
		return proxy;
	}

	currentMode(): ProxyMode {
		return this.mode;
	}

	stats(): ProxyStats {
		return {
			passed: this.passed,
			rejected503: this.rejected503,
			hung: this.hung,
			upstreamFailures: this.upstreamFailures,
		};
	}

	setMode(mode: ProxyMode): void {
		this.mode = mode;
		if (mode === "blackhole") return;
		this.releaseHeld();
	}

	async stop(): Promise<void> {
		this.releaseHeld();
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private releaseHeld(): void {
		for (const res of this.held) res.destroy();
		this.held.clear();
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const body = await readBody(req);
		if (this.mode === "blackhole") {
			this.hung++;
			this.held.add(res);
			res.on("close", () => this.held.delete(res));
			return;
		}
		if (this.mode === "503") {
			this.rejected503++;
			res.writeHead(503, { "content-type": "application/json" });
			res.end('{"error":"chaos-503"}');
			return;
		}
		await this.forward(body, res);
	}

	private async forward(body: Buffer, res: ServerResponse): Promise<void> {
		try {
			const upstream = await fetch(this.upstreamUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
				signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
			});
			const payload = Buffer.from(await upstream.arrayBuffer());
			this.passed++;
			res.writeHead(upstream.status, { "content-type": "application/json" });
			res.end(payload);
		} catch {
			this.upstreamFailures++;
			res.writeHead(502, { "content-type": "application/json" });
			res.end('{"error":"chaos-upstream"}');
		}
	}
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", () => resolve(Buffer.concat(chunks)));
	});
}
