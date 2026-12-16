import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChaosProxy } from "../../benchmarks/dimension/chaos-proxy.js";

let upstream: Server;
let upstreamUrl: string;
let proxy: ChaosProxy;

beforeEach(async () => {
	upstream = createServer((req, res) => {
		req.resume();
		req.on("end", () => res.end('{"jsonrpc":"2.0","id":1,"result":"0x1"}'));
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
	proxy = await ChaosProxy.start(upstreamUrl);
});

afterEach(async () => {
	await proxy.stop();
	await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const post = (signal?: AbortSignal) =>
	fetch(proxy.url, {
		method: "POST",
		body: "{}",
		signal,
		headers: { "content-type": "application/json" },
	});

describe("ChaosProxy", () => {
	it("forwards in pass mode", async () => {
		const response = await post();
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("0x1");
		expect(proxy.stats().passed).toBe(1);
	});

	it("answers 503 in 503 mode and recovers", async () => {
		proxy.setMode("503");
		expect((await post()).status).toBe(503);
		proxy.setMode("pass");
		expect((await post()).status).toBe(200);
		expect(proxy.stats().rejected503).toBe(1);
	});

	it("hangs requests in blackhole mode and drops them on restore", async () => {
		proxy.setMode("blackhole");
		const pending = post().then(
			() => "resolved",
			() => "dropped",
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(proxy.stats().hung).toBe(1);
		proxy.setMode("pass");
		expect(await pending).toBe("dropped");
	});
});
