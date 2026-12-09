import { describe, expect, it } from "vitest";
import {
	HARNESS_FLAG_SPECS,
	type HarnessFlagsSettings,
	resolveHarnessFlagEnv,
} from "../src/core/harness-flag-settings.ts";
import { collectOptInHarnessFlags } from "../src/core/harness-flag-snapshot.ts";
import {
	collectOptInHarnessExtensions,
	OPT_IN_HARNESS_EXTENSION_SPECS,
} from "../src/core/opt-in-harness-extensions.ts";

describe("harness-flag-snapshot parity", () => {
	it("records OMK_SUBAGENT_ADAPTORCH, enforce modes, and Round 2 opt-in flags while staying undefined when unset (G0 parity)", () => {
		expect(collectOptInHarnessFlags({})).toBeUndefined();
		expect(collectOptInHarnessFlags({ OMK_SUBAGENT_ADAPTORCH: "0" })).toBeUndefined();
		expect(collectOptInHarnessFlags({ OMK_SUBAGENT_ADAPTORCH: "shadow" })).toEqual(["OMK_SUBAGENT_ADAPTORCH"]);
		expect(collectOptInHarnessFlags({ OMK_SUBAGENT_ADAPTORCH: "enforce" })).toEqual(["OMK_SUBAGENT_ADAPTORCH"]);
		expect(collectOptInHarnessFlags({ OMK_WRITE_STALE_GUARD: "enforce" })).toEqual(["OMK_WRITE_STALE_GUARD"]);
		expect(
			collectOptInHarnessFlags({
				OMK_READ_DEDUP: "1",
				OMK_TOOL_CIRCUIT_BREAKER: "1",
				OMK_EDIT_OSCILLATION_GUARD: "1",
				OMK_TOOL_RESULT_BUDGET: "1",
			}),
		).toEqual(["OMK_EDIT_OSCILLATION_GUARD", "OMK_READ_DEDUP", "OMK_TOOL_CIRCUIT_BREAKER", "OMK_TOOL_RESULT_BUDGET"]);
	});

	it("tracks every HARNESS_FLAG_SPECS entry when enabled through resolveHarnessFlagEnv", () => {
		for (const spec of HARNESS_FLAG_SPECS) {
			const values: readonly HarnessFlagsSettings[typeof spec.key][] =
				spec.kind === "write-stale-guard" ? ["shadow", "enforce"] : [true];
			for (const value of values) {
				const env = resolveHarnessFlagEnv({ [spec.key]: value } as HarnessFlagsSettings, {});
				expect(collectOptInHarnessFlags(env), `${spec.key}=${String(value)} (${spec.envVar})`).toContain(
					spec.envVar,
				);
			}
		}
	});

	it("collects zero opt-in harness extensions when off and tracks every registered extension spec in snapshot flags", () => {
		expect(collectOptInHarnessExtensions({})).toEqual([]);
		for (const spec of OPT_IN_HARNESS_EXTENSION_SPECS) {
			const env: NodeJS.ProcessEnv = { [spec.envVar]: "1" };
			expect(collectOptInHarnessExtensions(env)).toHaveLength(1);
			expect(collectOptInHarnessFlags(env)).toContain(spec.envVar);
		}
		const allOn: NodeJS.ProcessEnv = Object.fromEntries(
			OPT_IN_HARNESS_EXTENSION_SPECS.map((spec) => [spec.envVar, "1"]),
		);
		expect(collectOptInHarnessExtensions(allOn)).toHaveLength(OPT_IN_HARNESS_EXTENSION_SPECS.length);
	});
});
