import { describe, expect, it } from "vitest";
import { smokeLaunchPlan } from "../manual/smoke-launcher.mjs";

describe("portable smoke launcher", () => {
	it.each(["20.3.0", "20.5.1"])("uses exported environment on Node %s", (version) => {
		expect(smokeLaunchPlan(version, true)).toEqual({ nodeArgs: [], warnAboutEnvFile: true });
	});
	it.each(["20.6.0", "20.19.0", "22.0.0", "24.0.0"])(
		"loads an existing .env with the supported flag on Node %s",
		(version) => {
			expect(smokeLaunchPlan(version, true)).toEqual({
				nodeArgs: ["--env-file=.env"],
				warnAboutEnvFile: false,
			});
		},
	);
	it.each(["20.3.0", "20.6.0", "22.0.0"])("does not require .env on Node %s", (version) => {
		expect(smokeLaunchPlan(version, false)).toEqual({ nodeArgs: [], warnAboutEnvFile: false });
	});
});
