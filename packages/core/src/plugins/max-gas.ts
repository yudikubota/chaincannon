import { MaxGasPolicy } from "../defaults/max-gas-policy.js";
import { ConfigurationError } from "../error-config.js";
import type { MaxGasOptions } from "../interfaces/gas-policy.js";
import type { ChainCannonPlugin } from "../interfaces/plugin.js";

export const maxGas: ChainCannonPlugin<MaxGasOptions> = (context, options) => {
	if (!options) throw new ConfigurationError({ field: "maxGas.options", reason: "missing" });
	const unregister = context.registerGasPolicy(new MaxGasPolicy(options));
	let registered = true;
	return () => {
		if (!registered) return;
		registered = false;
		unregister();
	};
};
