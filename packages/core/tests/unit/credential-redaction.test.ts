import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { JsonRpcClient } from "../../src/defaults/json-rpc-transport.js";
import { DefaultRpcExecutor } from "../../src/defaults/rpc-executor.js";
import { SystemClock } from "../../src/defaults/system-clock.js";
import { ConfigurationError } from "../../src/error-classes.js";
import { ChainCannon } from "../../src/index.js";
import { AdvancedChainCannon } from "../../src/lifecycle/advanced-chaincannon.js";
import { lifecycleFixture } from "./lifecycle-fixture.js";

const SECRET = "SECRET_KEY";
const URLS = [
	`https://rpc.example/v2/${SECRET}`,
	`https://rpc.example/?apikey=${SECRET}`,
	`https://rpc.example/#${SECRET}`,
];

function dump(value: unknown): string {
	let json = "";
	try {
		json = JSON.stringify(value) ?? "";
	} catch {
		// throwing is acceptable; nothing leaks
	}
	return `${inspect(value, { depth: 10, showHidden: true })}\n${json}`;
}

describe("credential redaction", () => {
	it.each(URLS)("hides %s from ChainCannon and AdvancedChainCannon dumps", (url) => {
		const { config } = lifecycleFixture();
		const withUrl = { ...config, rpcEndpoints: [{ endpointId: "a", url }] };
		expect(
			dump(
				new ChainCannon({
					chainId: config.chainId,
					wallets: config.wallets,
					rpcEndpoints: withUrl.rpcEndpoints,
				}),
			),
		).not.toContain(SECRET);
		expect(dump(new AdvancedChainCannon(withUrl))).not.toContain(SECRET);
	});

	it.each(URLS)("hides %s from DefaultRpcExecutor and JsonRpcClient dumps", (url) => {
		const executor = new DefaultRpcExecutor({
			clock: new SystemClock(),
			endpoints: [{ endpointId: "a", url }],
			requestTimeoutMs: 1_000,
			cooldownMs: 100,
			maxCooldownMs: 400,
			readMaxAttempts: 1,
		});
		expect(dump(executor)).not.toContain(SECRET);
		expect(dump(new JsonRpcClient(url))).not.toContain(SECRET);
	});
});

describe("RPC URL validation", () => {
	const build = (url: string) => {
		const { config } = lifecycleFixture();
		return new ChainCannon({
			chainId: config.chainId,
			wallets: config.wallets,
			rpcEndpoints: [{ endpointId: "a", url }],
		});
	};

	it.each(["http://h.example", "https://h.example"])("accepts %s", (url) =>
		expect(() => build(url)).not.toThrow(),
	);

	it.each([
		"ftp://h.example",
		"file:///etc/passwd",
		"not a url",
		"ws://h.example",
		"wss://h.example",
	])("rejects %s", (url) => {
		expect(() => build(url)).toThrow(ConfigurationError);
	});

	it("explains that only http and https endpoints are supported", () => {
		expect(() => build("wss://h.example")).toThrow(/only http:\/\/ and https:\/\//);
	});

	it("accepts ws and wss with a custom components.rpc, still rejecting userinfo", () => {
		const { config } = lifecycleFixture();
		const withUrl = (url: string) => ({ ...config, rpcEndpoints: [{ endpointId: "a", url }] });
		expect(() => new AdvancedChainCannon(withUrl("wss://h.example"))).not.toThrow();
		expect(() => new AdvancedChainCannon(withUrl("ws://h.example"))).not.toThrow();
		expect(() => new AdvancedChainCannon(withUrl(`wss://user:${SECRET}@h.example`))).toThrow(
			ConfigurationError,
		);
	});

	it("rejects userinfo without echoing it", () => {
		let caught: unknown;
		try {
			build(`https://user:${SECRET}@rpc.example/path`);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigurationError);
		const message = (caught as ConfigurationError).message;
		expect(message).toContain("path");
		expect(message).toContain("https://rpc.example");
		expect(message).not.toContain(SECRET);
		expect(message).not.toContain(`user:${SECRET}`);
		expect(dump(caught)).not.toContain(SECRET);
	});
});
