import { afterEach, expect, it } from "vitest";
import { DefaultRpcExecutor } from "../../src/advanced.js";
import type { SubmittedEvent } from "../../src/index.js";
import { type ChaosProxy, startChaosProxy } from "./chaos-proxy.js";
import {
	type AnvilNode,
	createAdvancedCannon,
	E2EFailureError,
	fundedWallets,
	startAnvil,
	until,
} from "./helpers.js";

let node: AnvilNode | undefined;
let proxies: ChaosProxy[] = [];
afterEach(async () => {
	await Promise.all(proxies.map((proxy) => proxy.stop()));
	proxies = [];
	await node?.stop();
	node = undefined;
});

const WINDOW_MS = 6_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("routes around 503, blackhole and send-429 endpoints and recovers after the window", async () => {
	node = await startAnvil("auto");
	const wallets = await fundedWallets(node.url, 8);
	proxies = await Promise.all(
		(["healthy", "503-window", "blackhole-window", "429-after-first-send"] as const).map((mode) =>
			startChaosProxy(node?.url ?? "", mode),
		),
	);
	const [healthy, down, blackhole, sendLimited] = proxies as [
		ChaosProxy,
		ChaosProxy,
		ChaosProxy,
		ChaosProxy,
	];
	let executor: DefaultRpcExecutor | undefined;
	const cannon = createAdvancedCannon(
		proxies.map((proxy) => proxy.url),
		wallets,
		{
			rpcTimeoutMs: 1_000,
			confirmationPollIntervalMs: 100,
			components: {
				rpc: (options) => {
					executor = new DefaultRpcExecutor(options);
					return executor;
				},
			},
		},
	);
	const submitted: SubmittedEvent[] = [];
	let unknownOutcomes = 0;
	cannon.on("submitted", (event) => {
		submitted.push(event);
	});
	cannon.on("uncertain", () => {
		unknownOutcomes++;
	});
	cannon.on("dropped", () => {
		unknownOutcomes++;
	});
	const health = () => {
		if (!executor) throw new E2EFailureError("executor not created");
		return executor.health();
	};
	const endpointOf = (proxy: ChaosProxy) => `rpc-${proxies.indexOf(proxy)}`;
	const sendAll = (count: number, offset = 0) =>
		Promise.all(
			Array.from({ length: count }, (_, index) => {
				const { address } = wallets[(offset + index) % wallets.length]!;
				return cannon.sendAndWait({ to: address, value: 0n, gas: 21_000n }, { wallet: address });
			}),
		);
	try {
		await cannon.init();
		await sendAll(24);
		const baseline = submitted.length;

		down.active = true;
		blackhole.active = true;
		const windowStart = performance.now();
		const reads: Promise<unknown>[] = [];
		const sends: Promise<unknown>[] = [];
		for (let tick = 0; tick < 12; tick++) {
			sends.push(sendAll(4, tick * 4));
			reads.push(
				(executor as DefaultRpcExecutor).read({
					method: "eth_getBlockByNumber",
					params: ["latest"],
					routing: { chainId: 31337 },
					control: { signal: new AbortController().signal, deadlineMs: performance.now() + 5_000 },
				}),
			);
			await sleep(400);
		}
		const readResults = await Promise.allSettled(reads);
		await Promise.all(sends);
		await sleep(Math.max(0, WINDOW_MS - (performance.now() - windowStart)));
		const inWindow = submitted.slice(baseline);
		const during = health();
		down.active = false;
		blackhole.active = false;

		expect(readResults.every((result) => result.status === "fulfilled")).toBe(true);
		expect(unknownOutcomes).toBe(0);
		expect(inWindow).toHaveLength(48);
		// No wallet stays pinned to an endpoint that cannot take its sends.
		for (const faulty of [down, blackhole, sendLimited])
			expect(
				during.find((item) => item.endpointId === endpointOf(faulty))?.pinnedWallets,
				faulty.mode,
			).toBe(0);
		const lateWindow = inWindow.slice(inWindow.length / 2);
		expect(lateWindow.every((event) => event.endpoint.endpointId === endpointOf(healthy))).toBe(
			true,
		);
		expect(sendLimited.acceptedSends).toBeLessThanOrEqual(1);
		expect(sendLimited.rejectedSends).toBeGreaterThan(0);

		down.mark();
		blackhole.mark();
		await until(async () => {
			await sendAll(2);
			return [down, blackhole].every(
				(proxy) =>
					health().find((item) => item.endpointId === endpointOf(proxy))?.breaker === "closed",
			);
		}, 30_000);
		expect(down.servedSinceMark).toBeGreaterThan(0);
		expect(blackhole.servedSinceMark).toBeGreaterThan(0);
		expect(unknownOutcomes).toBe(0);
	} finally {
		await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
	}
}, 90_000);
