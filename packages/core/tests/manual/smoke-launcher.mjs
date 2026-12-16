import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function smokeLaunchPlan(nodeVersion, hasEnvFile) {
	const [major, minor] = nodeVersion.split(".").map(Number);
	const supportsEnvFile = major > 20 || (major === 20 && minor >= 6);
	return {
		nodeArgs: hasEnvFile && supportsEnvFile ? ["--env-file=.env"] : [],
		warnAboutEnvFile: hasEnvFile && !supportsEnvFile,
	};
}

function launch() {
	const plan = smokeLaunchPlan(process.versions.node, existsSync(".env"));
	if (plan.warnAboutEnvFile)
		console.error("Node <20.6 cannot load .env; export CHAINCANNON_* variables before pnpm smoke.");
	// The tsx CLI selects the loader supported by the running Node version.
	const cli = createRequire(import.meta.url).resolve("tsx/cli");
	const result = spawnSync(process.execPath, [...plan.nodeArgs, cli, "tests/manual/smoke.ts"], {
		stdio: "inherit",
	});
	if (result.error) console.error("SMOKE_LAUNCH_FAILED");
	process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) launch();
