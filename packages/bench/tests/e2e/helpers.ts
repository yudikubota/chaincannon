import type { WalletSigner } from "@chaincannon/core";
import { ChainCannonBench } from "../../src/index.js";
import type { ChainCannonBenchConfig } from "../../src/types.js";

export {
	deployCounter,
	fundedWallets,
	nonce,
	receipt,
	rpc,
	startAnvil,
	until,
} from "../../../core/tests/e2e/helpers.js";

export function createCannon(
	url: string,
	wallets: readonly WalletSigner[],
	overrides: Partial<ChainCannonBenchConfig> = {},
): ChainCannonBench {
	return new ChainCannonBench({
		chainId: 31337,
		wallets,
		rpcEndpoints: [{ endpointId: "anvil", url }],
		confirmationPollIntervalMs: 50,
		trackingTimeoutMs: 20_000,
		waitTimeoutMs: 20_000,
		rpcTimeoutMs: 1_000,
		...overrides,
	});
}
