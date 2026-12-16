import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	ChainCannon,
	SubmissionFailedError,
	type SubmissionRef,
	SubmissionUnknownError,
	TransactionRevertedError,
} from "@chaincannon/core";
import { encodeFunctionData, toEventSelector, toFunctionSelector } from "viem";
import { fundedWallets, nonce, rpc, until } from "../e2e/helpers.js";

const execFileAsync = promisify(execFile);
const mintAbi = [
	{
		name: "mint",
		type: "function",
		stateMutability: "nonpayable",
		inputs: [{ name: "id", type: "uint256" }],
		outputs: [],
	},
] as const;
const eventTopic = toEventSelector("Minted(uint256,address)");

interface Settings {
	mints: number;
	wallets: number;
	maxInFlight: number;
	failurePct: number;
	dropResponsePct: number;
	maxLatencyMs: number;
	seed: number;
}
type Outcome = "final success" | "reverted" | "not-submitted" | "unknown";
interface Result {
	outcome: Outcome;
	ref?: SubmissionRef;
	wallet?: string;
	latencyMs?: number;
	error?: string;
}
interface Proxy {
	url: string;
	calls: number;
	failures: number;
	droppedResponses: number;
	broadcastHashes: string[];
	stop(): Promise<void>;
}

function numberEnv(name: string, fallback: number, min: number, max: number): number {
	const raw = process.env[name];
	const value = raw === undefined ? fallback : Number(raw);
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw new Error(`${name} must be an integer from ${min} to ${max}`);
	return value;
}
function settings(): Settings {
	return {
		mints: numberEnv("SOAK_MINTS", 20_000, 1, 1_000_000),
		wallets: numberEnv("SOAK_WALLETS", 8, 1, 1_000),
		maxInFlight: numberEnv("SOAK_MAX_IN_FLIGHT", 500, 1, 1_000),
		failurePct: numberEnv("SOAK_FAILURE_PCT", 5, 0, 100),
		dropResponsePct: numberEnv("SOAK_DROP_RESPONSE_PCT", 2, 0, 100),
		maxLatencyMs: numberEnv("SOAK_MAX_LATENCY_MS", 300, 0, 30_000),
		seed: numberEnv("SOAK_SEED", 42, 1, 2_147_483_647),
	};
}
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
	const server = createTcpServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No TCP port");
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return address.port;
}

async function startAnvil(): Promise<{ url: string; stop(): Promise<void> }> {
	const port = await freePort();
	const child: ChildProcess = spawn(
		"anvil",
		[
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--silent",
			"--block-time",
			"2",
			"--gas-limit",
			"30000000",
		],
		{ stdio: "ignore" },
	);
	let spawnError: Error | undefined;
	child.once("error", (error) => {
		spawnError = error;
	});
	const url = `http://127.0.0.1:${port}`;
	try {
		await until(async () => {
			if (spawnError || child.exitCode !== null) throw spawnError ?? new Error("Anvil exited");
			try {
				await rpc(url, "eth_blockNumber");
				return true;
			} catch {
				return false;
			}
		}, 10_000);
	} catch (error) {
		child.kill("SIGTERM");
		throw error;
	}
	return {
		url,
		stop: async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			await new Promise<void>((resolve) => {
				child.once("exit", () => resolve());
				child.kill("SIGTERM");
			});
		},
	};
}

async function deploy(url: string): Promise<`0x${string}`> {
	const root = fileURLToPath(new URL("./", import.meta.url));
	const { stdout } = await execFileAsync("forge", [
		"inspect",
		"SoakMintCounter.sol:SoakMintCounter",
		"bytecode",
		"--root",
		root,
		"--contracts",
		".",
		"--out",
		join(tmpdir(), `chaincannon-soak-out-${process.pid}`),
		"--cache-path",
		join(tmpdir(), `chaincannon-soak-cache-${process.pid}`),
	]);
	const [from] = await rpc<string[]>(url, "eth_accounts");
	const hash = await rpc<string>(url, "eth_sendTransaction", [
		{ from, data: stdout.trim(), gas: "0x300000" },
	]);
	await until(async () => (await rpc(url, "eth_getTransactionReceipt", [hash])) !== null, 15_000);
	const receipt = await rpc<{ status: string; contractAddress: string | null }>(
		url,
		"eth_getTransactionReceipt",
		[hash],
	);
	if (receipt.status !== "0x1" || !receipt.contractAddress)
		throw new Error("Contract deployment failed");
	return receipt.contractAddress as `0x${string}`;
}

async function startProxy(
	upstream: string,
	fault: boolean,
	config: Settings,
	roll: () => number,
): Promise<Proxy> {
	let calls = 0;
	let failures = 0;
	let droppedResponses = 0;
	const broadcastHashes: string[] = [];
	const server: Server = createServer(async (request, response) => {
		calls++;
		try {
			let raw = "";
			for await (const chunk of request) raw += String(chunk);
			const call = JSON.parse(raw) as { method: string };
			if (fault) {
				await delay(Math.floor(roll() * (config.maxLatencyMs + 1)));
				if (roll() * 100 < config.failurePct) {
					failures++;
					response.writeHead(503, { "content-type": "application/json" });
					response.end(
						JSON.stringify({
							jsonrpc: "2.0",
							error: { code: -32000, message: "injected proxy failure" },
							id: null,
						}),
					);
					return;
				}
			}
			const upstreamResponse = await fetch(upstream, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: raw,
			});
			const body = await upstreamResponse.text();
			if (call.method === "eth_sendRawTransaction") {
				const parsed = JSON.parse(body) as { result?: string };
				if (parsed.result) broadcastHashes.push(parsed.result);
				if (fault && roll() * 100 < config.dropResponsePct) {
					droppedResponses++;
					response.destroy();
					return;
				}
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
	if (!address || typeof address === "string") throw new Error("Proxy has no TCP port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		get calls() {
			return calls;
		},
		get failures() {
			return failures;
		},
		get droppedResponses() {
			return droppedResponses;
		},
		broadcastHashes,
		stop: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function percentile(values: number[], fraction: number): string {
	if (!values.length) return "n/a";
	const sorted = [...values].sort((a, b) => a - b);
	return `${Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]!)} ms`;
}
function memory(): { rssMb: number; heapMb: number } {
	const value = process.memoryUsage();
	return { rssMb: value.rss / 1_048_576, heapMb: value.heapUsed / 1_048_576 };
}
function gc(): void {
	(globalThis as { gc?: () => void }).gc?.();
}

async function onChainChecks(
	url: string,
	contract: string,
	wallets: readonly { address: string }[],
	results: readonly Result[],
): Promise<{
	supply: number;
	duplicateIds: number;
	missingFinalIds: number;
	nonceErrors: string[];
}> {
	const supply = Number(
		BigInt(
			await rpc<string>(url, "eth_call", [
				{ to: contract, data: toFunctionSelector("totalSupply()") },
				"latest",
			]),
		),
	);
	const logs = await rpc<{ topics: string[] }[]>(url, "eth_getLogs", [
		{
			address: contract,
			fromBlock: "0x0",
			toBlock: "latest",
			topics: [eventTopic],
		},
	]);
	const ids = new Map<number, number>();
	for (const log of logs) {
		const id = Number(BigInt(log.topics[1]!));
		ids.set(id, (ids.get(id) ?? 0) + 1);
	}
	const duplicateIds = [...ids.values()].filter((count) => count > 1).length;
	const missingFinalIds = results.filter(
		(item, id) => item?.outcome === "final success" && ids.get(id) !== 1,
	).length;
	const end = Number(BigInt(await rpc<string>(url, "eth_blockNumber")));
	const mined = new Map(wallets.map((wallet) => [wallet.address.toLowerCase(), 0]));
	// Full blocks count mined transactions, including reverts and attempts absent from the API result.
	for (let start = 0; start <= end; start += 32) {
		const blocks = await Promise.all(
			Array.from({ length: Math.min(32, end - start + 1) }, (_, offset) =>
				rpc<{ transactions: { from: string }[] }>(url, "eth_getBlockByNumber", [
					`0x${(start + offset).toString(16)}`,
					true,
				]),
			),
		);
		for (const block of blocks)
			for (const tx of block.transactions) {
				const address = tx.from.toLowerCase();
				if (mined.has(address)) mined.set(address, mined.get(address)! + 1);
			}
	}
	const nonceErrors: string[] = [];
	for (const wallet of wallets) {
		const actual = await nonce(url, wallet.address);
		const counted = mined.get(wallet.address.toLowerCase()) ?? 0;
		if (actual !== counted)
			nonceErrors.push(`${wallet.address}: nonce ${actual}, mined ${counted}`);
	}
	return { supply, duplicateIds, missingFinalIds, nonceErrors };
}

async function main(): Promise<void> {
	const config = settings();
	const roll = random(config.seed);
	const started = performance.now();
	const node = await startAnvil();
	let fault: Proxy | undefined;
	let clean: Proxy | undefined;
	let cannon: ChainCannon | undefined;
	let sampler: ReturnType<typeof setInterval> | undefined;
	let chaos: ReturnType<typeof setInterval> | undefined;
	const warnings: string[] = [];
	const onWarning = (warning: Error) => {
		if (warning.name === "MaxListenersExceededWarning") warnings.push(warning.message);
	};
	process.on("warning", onWarning);
	try {
		const contract = await deploy(node.url);
		const wallets = await fundedWallets(node.url, config.wallets);
		fault = await startProxy(node.url, true, config, roll);
		clean = await startProxy(node.url, false, config, roll);
		cannon = new ChainCannon({
			chainId: 31337,
			wallets,
			rpcEndpoints: [
				{ endpointId: "fault", url: fault.url },
				{ endpointId: "clean", url: clean.url },
			],
			maxInFlight: config.maxInFlight,
			maxTrackedOperations: Math.max(1_000, config.maxInFlight * 2),
			confirmationPollIntervalMs: 500,
			rpcTimeoutMs: 2_000,
			replacement: { afterMs: 4_000, repairIntervalMs: 1_000, maxReplacements: 5 },
		});
		let replacements = 0;
		let quarantines = 0;
		const submittedAt = new Map<string, number>();
		cannon.on("submitted", (event) => {
			submittedAt.set(event.operationId, performance.now());
		});
		cannon.on("replaced", (event) => {
			if (event.reason === "fee-bump") replacements++;
		});
		cannon.on("dropped", () => {
			quarantines++;
		});
		await cannon.init();
		const results: Result[] = Array.from({ length: config.mints });
		const latencies: number[] = [];
		const samples = [{ at: 0, ...memory() }];
		let baselineHeap: number | undefined;
		let completed = 0;
		let next = 0;
		let firstFinalAt: number | undefined;
		let lastFinalAt: number | undefined;
		let dropAttempts = 0;
		let dropped = 0;
		let baseFeeBumped = false;
		let notSubmittedAttempts = 0;
		let fatal: Error | undefined;
		const sample = () => {
			const usage = memory();
			samples.push({ at: Math.round((performance.now() - started) / 1_000), ...usage });
			console.error(
				`soak progress ${completed}/${config.mints}, heap ${usage.heapMb.toFixed(1)} MiB`,
			);
		};
		sampler = setInterval(sample, 10_000);
		const inject = async () => {
			if (completed >= config.mints) return;
			const hashes = [...fault!.broadcastHashes.slice(-100), ...clean!.broadcastHashes.slice(-100)];
			for (let i = 0; i < Math.min(20, hashes.length); i++) {
				const hash = hashes[Math.floor(roll() * hashes.length)]!;
				const tx = await rpc<unknown>(node.url, "eth_getTransactionByHash", [hash]);
				if (!tx) continue;
				const receipt = await rpc<unknown>(node.url, "eth_getTransactionReceipt", [hash]);
				if (receipt) continue;
				dropAttempts++;
				const value = await rpc<string | null>(node.url, "anvil_dropTransaction", [hash]);
				if (value) dropped++;
				break;
			}
		};
		chaos = setInterval(() => {
			void inject().catch((error) => {
				fatal = error as Error;
			});
		}, 30_000);
		const runOne = async (id: number) => {
			let result: Result = { outcome: "not-submitted", error: "no attempt" };
			for (let attempt = 0; attempt < 12; attempt++) {
				const sentAt = performance.now();
				let ref: SubmissionRef | undefined;
				try {
					ref = await cannon!.send(
						{
							to: contract,
							data: encodeFunctionData({ abi: mintAbi, functionName: "mint", args: [BigInt(id)] }),
							gas: 100_000n,
						},
						{ operationId: `soak-${id}-attempt-${attempt}` },
					);
					const final = await cannon!.waitForConfirmation(ref);
					if (final.finality.receipt.status !== 1)
						throw new Error(`Success event has status ${final.finality.receipt.status}`);
					const now = performance.now();
					firstFinalAt ??= now;
					lastFinalAt = now;
					const latencyMs = now - (submittedAt.get(ref.operationId) ?? sentAt);
					latencies.push(latencyMs);
					result = { outcome: "final success", ref, wallet: ref.wallet, latencyMs };
					break;
				} catch (error) {
					if (error instanceof TransactionRevertedError)
						result = { outcome: "reverted", ref: error.ref, wallet: error.ref.wallet };
					else if (error instanceof SubmissionFailedError) {
						notSubmittedAttempts++;
						result = {
							outcome: "not-submitted",
							ref: error.ref,
							error: `${error.category}/${error.stage}`,
						};
						if (attempt < 11) {
							await delay(500 + attempt * 250);
							continue;
						}
					} else if (error instanceof SubmissionUnknownError)
						result = {
							outcome: "unknown",
							ref: error.ref,
							wallet: error.ref.wallet,
							error: error.reason,
						};
					else {
						fatal = error as Error;
						result = { outcome: "unknown", ref, error: String(error) };
					}
					break;
				} finally {
					submittedAt.delete(`soak-${id}-attempt-${attempt}`);
				}
			}
			results[id] = result;
			completed++;
			if (baselineHeap === undefined && completed >= config.mints / 4) {
				gc();
				baselineHeap = memory().heapMb;
			}
			if (!baseFeeBumped && completed >= config.mints / 4) {
				baseFeeBumped = true;
				try {
					const block = await rpc<{ baseFeePerGas: string }>(node.url, "eth_getBlockByNumber", [
						"latest",
						false,
					]);
					await rpc(node.url, "anvil_setNextBlockBaseFeePerGas", [
						`0x${(BigInt(block.baseFeePerGas) * 8n).toString(16)}`,
					]);
				} catch (error) {
					fatal = error as Error;
				}
			}
		};
		const workers = Array.from({ length: Math.min(config.maxInFlight, config.mints) }, async () => {
			while (!fatal && next < config.mints) await runOne(next++);
		});
		await Promise.all(workers);
		if (chaos) clearInterval(chaos);
		if (sampler) clearInterval(sampler);
		for (const result of results) {
			if (result?.outcome !== "unknown" || !result.ref) continue;
			try {
				const event = await cannon.waitForConfirmation(result.ref, { timeoutMs: 10_000 });
				if (event.finality.receipt.status === 1) {
					result.outcome = "final success";
					result.wallet = result.ref.wallet;
				}
			} catch (error) {
				if (error instanceof TransactionRevertedError) result.outcome = "reverted";
				else if (!(error instanceof SubmissionUnknownError)) fatal ??= error as Error;
			}
		}
		const closed = await cannon.close({ mode: "drain", timeoutMs: 20_000 });
		const checks = await onChainChecks(node.url, contract, wallets, results);
		gc();
		const finalHeap = memory().heapMb;
		const counts: Record<Outcome, number> = {
			"final success": 0,
			reverted: 0,
			"not-submitted": 0,
			unknown: 0,
		};
		for (const result of results) if (result) counts[result.outcome]++;
		const unresolved = new Set(closed.unresolved.map((record) => record.ref.operationId));
		const missingUnknown = results.filter(
			(result) =>
				(result?.outcome === "unknown" && !result.ref) ||
				(result?.outcome === "unknown" && !unresolved.has(result.ref!.operationId)),
		).length;
		const elapsed = (performance.now() - started) / 1_000;
		const sustained =
			firstFinalAt === undefined || lastFinalAt === undefined
				? 0
				: counts["final success"] / Math.max(1, (lastFinalAt - firstFinalAt) / 1_000);
		const heapOk = baselineHeap === undefined || finalHeap <= baselineHeap * 1.5;
		const ok =
			!fatal &&
			completed === config.mints &&
			counts["final success"] === config.mints &&
			checks.supply === counts["final success"] &&
			checks.duplicateIds === 0 &&
			checks.missingFinalIds === 0 &&
			checks.nonceErrors.length === 0 &&
			missingUnknown === 0 &&
			heapOk &&
			warnings.length === 0;
		console.log(`# Core soak: ${ok ? "PASS" : "FAIL"}\n`);
		console.log(`| Metric | Result |\n| --- | ---: |`);
		console.log(`| Target / completed | ${config.mints} / ${completed} |`);
		console.log(`| Wallets / maxInFlight | ${config.wallets} / ${config.maxInFlight} |`);
		console.log(`| Result retention | library defaults |`);
		console.log(
			`| Wall time / sustained confirmed TPS | ${elapsed.toFixed(1)} s / ${sustained.toFixed(1)} |`,
		);
		console.log(
			`| Submit to final p50 / p95 / p99 | ${percentile(latencies, 0.5)} / ${percentile(latencies, 0.95)} / ${percentile(latencies, 0.99)} |`,
		);
		console.log(
			`| Final success / reverted / not-submitted / unknown | ${counts["final success"]} / ${counts.reverted} / ${counts["not-submitted"]} / ${counts.unknown} |`,
		);
		console.log(`| Definite not-submitted attempts retried | ${notSubmittedAttempts} |`);
		console.log(`| Replacements / quarantines | ${replacements} / ${quarantines} |`);
		console.log(
			`| Drop attempts / successful drops / base-fee bump | ${dropAttempts} / ${dropped} / ${baseFeeBumped ? "yes" : "no"} |`,
		);
		console.log(
			`| Fault RPC calls/s / clean RPC calls/s | ${(fault.calls / elapsed).toFixed(1)} / ${(clean.calls / elapsed).toFixed(1)} |`,
		);
		console.log(
			`| Injected request failures / lost broadcast responses | ${fault.failures} / ${fault.droppedResponses} |`,
		);
		console.log(
			`| RSS initial / peak / final | ${samples[0]!.rssMb.toFixed(1)} / ${Math.max(...samples.map((value) => value.rssMb)).toFixed(1)} / ${memory().rssMb.toFixed(1)} MiB |`,
		);
		console.log(
			`| Heap at 25% / peak / final after GC | ${baselineHeap?.toFixed(1) ?? "n/a"} / ${Math.max(...samples.map((value) => value.heapMb)).toFixed(1)} / ${finalHeap.toFixed(1)} MiB |`,
		);
		console.log(
			`| Counter / duplicate IDs / missing final IDs | ${checks.supply} / ${checks.duplicateIds} / ${checks.missingFinalIds} |`,
		);
		console.log(
			`| Nonce mismatches / unknown absent from close manifest / MaxListeners warnings | ${checks.nonceErrors.length} / ${missingUnknown} / ${warnings.length} |`,
		);
		const failureCounts = new Map<string, number>();
		for (const result of results)
			if (result?.error)
				failureCounts.set(result.error, (failureCounts.get(result.error) ?? 0) + 1);
		if (failureCounts.size)
			console.log(
				`\nFailure reasons: ${[...failureCounts].map(([reason, count]) => `${reason}=${count}`).join(", ")}`,
			);
		if (fatal) console.log(`\nFatal: ${fatal.stack ?? fatal}`);
		if (checks.nonceErrors.length) console.log(`\nNonce errors: ${checks.nonceErrors.join("; ")}`);
		if (!heapOk)
			console.log(
				`\nHeap assertion failed: ${finalHeap.toFixed(1)} > 1.5 × ${baselineHeap?.toFixed(1)} MiB`,
			);
		if (!ok) process.exitCode = 1;
	} finally {
		if (chaos) clearInterval(chaos);
		if (sampler) clearInterval(sampler);
		if (cannon && cannon.state !== "closed")
			await cannon.close({ mode: "cancel", timeoutMs: 2_000 });
		await fault?.stop();
		await clean?.stop();
		await node.stop();
		process.off("warning", onWarning);
	}
}

void main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
