import { pathToFileURL } from "node:url";
import { createEoaSigner, type RpcEndpointOptions, type WalletSigner } from "@chaincannon/core";

// Defaults target a local Anvil node (`anvil`), so every example runs without configuration.
export const chainId = Number(process.env.CHAIN_ID ?? 31337);

/** RPC_URLS is a comma-separated list; each URL becomes one failover endpoint. */
export const rpcEndpoints: RpcEndpointOptions[] = (process.env.RPC_URLS ?? "http://127.0.0.1:8545")
	.split(",")
	.map((url, index) => ({ endpointId: `rpc-${index + 1}`, url: url.trim() }));

/** Falls back to a throwaway key made of one repeated hex digit. Never use these on a real network. */
export function signerFromEnv(name: string, fallbackDigit: string): WalletSigner {
	return createEoaSigner(process.env[name] ?? `0x${fallbackDigit.repeat(64)}`);
}

export const recipient = (process.env.RECIPIENT ??
	"0x000000000000000000000000000000000000dEaD") as `0x${string}`;

/** Runs `main` when the file is executed directly, e.g. `npx tsx docs/examples/src/01-quickstart.ts`. */
export function runIfMain(meta: ImportMeta, main: () => Promise<void>): void {
	if (!process.argv[1] || meta.url !== pathToFileURL(process.argv[1]).href) return;
	main().catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
}
