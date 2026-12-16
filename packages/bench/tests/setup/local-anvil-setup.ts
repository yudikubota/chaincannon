import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "dotenv";
import { type Abi, type Address, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { setAutomine } from "../e2e/anvil-rpc.js";

type Artifact = {
	abi: Abi;
	bytecode: { object: `0x${string}` };
};

type DeploymentRegistry = Record<string, Record<string, string | null>>;

export async function setupLocalAnvilContracts(): Promise<void> {
	const localEnv = resolve(process.cwd(), ".env.test");
	const exampleEnv = resolve(process.cwd(), ".env.test.example");
	config({ path: existsSync(localEnv) ? localEnv : exampleEnv, override: true });

	const repoRoot = process.cwd();
	const artifactRoot = resolve(repoRoot, "contracts/out");
	const deploymentsPath = resolve(repoRoot, "contracts/deployments.anvil.json");

	const rpcUrl = process.env.RPC_PROVIDERS?.split(",")
		.map((s) => s.trim())
		.filter(Boolean)[0];
	if (!rpcUrl) throw new Error("RPC_PROVIDERS not set in .env.test");

	const deployerKey = process.env.DEPLOYER_KEY ?? process.env.WALLETS?.split(",")[0];
	if (!deployerKey) throw new Error("DEPLOYER_KEY or WALLETS must be set in .env.test");

	const chainId = process.env.CHAIN_ID ? Number(process.env.CHAIN_ID) : 31337;
	const account = privateKeyToAccount(deployerKey as `0x${string}`);
	await setAutomine(rpcUrl, true);

	function loadArtifact(name: string): Artifact {
		const artifactPath = resolve(artifactRoot, `${name}.sol/${name}.json`);
		return JSON.parse(readFileSync(artifactPath, "utf8")) as Artifact;
	}

	function loadExistingDeployments(): DeploymentRegistry | null {
		try {
			const raw = readFileSync(deploymentsPath, "utf8");
			return JSON.parse(raw) as DeploymentRegistry;
		} catch {
			return null;
		}
	}

	async function hasCode(address: Address): Promise<boolean> {
		const bytecode = await publicClient.getBytecode({ address });
		return Boolean(bytecode && bytecode !== "0x");
	}

	async function deploy(
		walletClient: ReturnType<typeof createWalletClient>,
		publicClient: ReturnType<typeof createPublicClient>,
		name: string,
	): Promise<Address> {
		const artifact = loadArtifact(name);
		const hash = await walletClient.deployContract({
			abi: artifact.abi,
			bytecode: artifact.bytecode.object,
		});
		const receipt = await publicClient.waitForTransactionReceipt({ hash });
		if (!receipt.contractAddress) {
			throw new Error(`Deployment failed for ${name}`);
		}
		return receipt.contractAddress;
	}

	const publicClient = createPublicClient({
		transport: http(rpcUrl),
	});
	const walletClient = createWalletClient({
		account,
		transport: http(rpcUrl),
	});

	const existingDeployments = loadExistingDeployments();
	const chainKey = String(chainId);
	const existingForChain = existingDeployments?.[chainKey] ?? {};

	console.log("Preparing local test contracts on Anvil...");
	console.log(`RPC: ${rpcUrl}`);
	console.log(`Chain ID: ${chainId}`);
	console.log(`Deployer: ${account.address}`);

	const deployed: Record<string, string> = {};

	const simpleMintTokenAddress = existingForChain.SimpleMintToken as Address | undefined;
	if (simpleMintTokenAddress && (await hasCode(simpleMintTokenAddress))) {
		deployed.SimpleMintToken = simpleMintTokenAddress;
	} else {
		deployed.SimpleMintToken = await deploy(walletClient, publicClient, "SimpleMintToken");
	}

	const chainCannonTestsAddress = existingForChain.ChainCannonTests as Address | undefined;
	if (chainCannonTestsAddress && (await hasCode(chainCannonTestsAddress))) {
		deployed.ChainCannonTests = chainCannonTestsAddress;
	} else {
		deployed.ChainCannonTests = await deploy(walletClient, publicClient, "ChainCannonTests");
	}

	const deployments = {
		[chainKey]: {
			network: "anvil",
			...deployed,
		},
	};

	writeFileSync(deploymentsPath, `${JSON.stringify(deployments, null, 2)}\n`);

	console.log(`SimpleMintToken deployed at: ${deployed.SimpleMintToken}`);
	console.log(`ChainCannonTests deployed at: ${deployed.ChainCannonTests}`);
	console.log(`Wrote local deployment registry: ${deploymentsPath}`);
}
