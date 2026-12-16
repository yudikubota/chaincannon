import { execSync, spawn } from "node:child_process";
import { setupLocalAnvilContracts } from "./local-anvil-setup.js";

export default async function () {
	console.log("\n[Global Setup] Starting Anvil node...");

	// Start anvil in a new process group so we can kill it and its children
	const anvil = spawn("anvil", ["--port", "8545"], {
		stdio: "ignore",
		detached: true,
	});

	if (!anvil.pid) {
		throw new Error("Failed to start Anvil process");
	}

	// Ensure anvil is killed if the main process exits unexpectedly
	const killAnvil = () => {
		try {
			process.kill(-anvil.pid!, "SIGTERM");
		} catch (_e) {
			// ignore
		}
	};

	process.on("exit", killAnvil);
	process.on("SIGINT", killAnvil);
	process.on("SIGTERM", killAnvil);

	// Wait for anvil to be ready
	let ready = false;
	for (let i = 0; i < 20; i++) {
		try {
			const response = await fetch("http://127.0.0.1:8545", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
			});
			if (response.ok) {
				ready = true;
				break;
			}
		} catch (_e) {
			// ignore
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}

	if (!ready) {
		killAnvil();
		throw new Error("Anvil node failed to start or respond within 10 seconds");
	}

	console.log("[Global Setup] Anvil node is ready.");

	try {
		console.log("[Global Setup] Building contracts...");
		execSync("pnpm forge:build", { stdio: "inherit" });

		console.log("[Global Setup] Deploying contracts...");
		await setupLocalAnvilContracts();
		console.log("[Global Setup] Contracts deployed successfully.");
	} catch (error) {
		console.error("[Global Setup] Failed during contract build/deployment:", error);
		killAnvil();
		throw error;
	}

	// Return teardown function for Vitest
	return async () => {
		console.log("\n[Global Teardown] Stopping Anvil node...");
		killAnvil();
		process.off("exit", killAnvil);
		process.off("SIGINT", killAnvil);
		process.off("SIGTERM", killAnvil);
	};
}
