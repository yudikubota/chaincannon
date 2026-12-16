import { config } from "dotenv";

config();

import { deriveTreasuryWallet, loadMnemonic } from "../../benchmarks/lib/seed-wallets.js";

const treasury = deriveTreasuryWallet(loadMnemonic());
console.log("Treasury:", treasury.address);

const rpc = process.env.RPC_ANVIL_LOCAL?.split(",")[0] ?? "http://127.0.0.1:8545";
const res = await fetch(rpc, {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({
		jsonrpc: "2.0",
		method: "anvil_setBalance",
		params: [treasury.address, "0x21e19e0c9bab2400000"], // 10,000 ETH
		id: 1,
	}),
});
console.log(await res.json());
