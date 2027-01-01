import { describe, expect, it } from "vitest";
import { runApexHarnessCommand } from "../src/core/apex-harness-report.ts";
import { isApexHarnessCommandEnabled } from "../src/core/apex-harness-status.ts";
import { collectOptInHarnessFlags } from "../src/core/harness-flag-snapshot.ts";
import {
	applyGlobalApexHarnessFlagsToEnv,
	describeActiveHarnessProfile,
	HARNESS_PROFILE_PRESETS,
	resolveEffectiveHarnessEnv,
} from "../src/core/harness-profile.ts";

describe("Apex harness profile, settings.harnessFlags bridge, and /harness status", () => {
	it("returns exact baseEnv reference when profile and harnessFlags are absent (G0 parity)", () => {
		const base: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
		expect(resolveEffectiveHarnessEnv(undefined, base)).toBe(base);
		expect(resolveEffectiveHarnessEnv({ harnessFlags: {} }, base)).toBe(base);
		expect(describeActiveHarnessProfile(base)).toEqual({ profile: "off", activeFlags: [] });
	});

	it("enforces strict precedence: baseEnv > settings.harnessFlags > profile preset", () => {
		const resolved = resolveEffectiveHarnessEnv(
			{
				harnessFlags: {
					harnessProfile: "apex",
					goalAwareSkimmer: false,
					compactLowEffort: true,
					nativeSubagents: "auto",
				},
			},
			{
				OMK_EPISODE_FOLDING: "0",
			},
		);
		expect(resolved.OMK_HARNESS_PROFILE).toBe("apex");
		expect(resolved.OMK_EFFORT_ENGINE).toBe("v2");
		expect(resolved.OMK_TOKEN_ECONOMY).toBe("1");
		expect(resolved.OMK_CACHE_COST_GATE).toBe("1");
		expect(resolved.OMK_TRAJECTORY_DIET).toBe("1");
		expect(resolved.OMK_GOAL_AWARE_SKIMMER).toBe("0");
		expect(resolved.OMK_EPISODE_FOLDING).toBe("0");
		expect(resolved.OMK_NATIVE_SUBAGENTS).toBe("auto");

		const summary = describeActiveHarnessProfile(resolved);
		expect(summary.profile).toBe("apex");
		expect(summary.activeFlags).toContain("OMK_EFFORT_ENGINE");
		expect(summary.activeFlags).not.toContain("OMK_EPISODE_FOLDING");
		expect(Object.keys(HARNESS_PROFILE_PRESETS.apex).length).toBeGreaterThanOrEqual(15);
	});

	it("snapshots new opt-in flags and renders /harness status subcommands", () => {
		const active = collectOptInHarnessFlags({
			OMK_TOKEN_ECONOMY: "1",
			OMK_CACHE_COST_GATE: "1",
			OMK_COMPACT_LOW_EFFORT: "1",
			OMK_HARNESS_PROFILE: "1",
		});
		expect(active).toEqual(
			expect.arrayContaining(["OMK_CACHE_COST_GATE", "OMK_COMPACT_LOW_EFFORT", "OMK_TOKEN_ECONOMY"]),
		);

		const status = runApexHarnessCommand("status", process.cwd(), {
			OMK_HARNESS_PROFILE: "apex",
			OMK_TOKEN_ECONOMY: "1",
			OMK_EFFORT_ENGINE: "v2",
		});
		expect(status).toContain("OMK harness profile: apex");
		expect(status).toContain("Subagent catalog:");
		expect(runApexHarnessCommand("economy", process.cwd(), {})).toContain("Token economy:");
		expect(runApexHarnessCommand("effort", process.cwd(), {})).toContain("EffortEngineV2:");
		expect(runApexHarnessCommand("bogus", process.cwd(), {})).toContain("Usage: /harness");
	});

	it("lets per-flag overrides beat presets, ignores prototype keys, and scopes key-specific snapshot values", () => {
		const target: NodeJS.ProcessEnv = {};
		applyGlobalApexHarnessFlagsToEnv(
			{ harnessProfile: "apex", tokenEconomy: false, effortEngineV2: false, toString: true },
			target,
		);
		expect(target.OMK_TOKEN_ECONOMY).toBe("0");
		expect(target.OMK_EFFORT_ENGINE).toBe("v1");
		expect(Object.keys(target).some((k) => k.includes("toString"))).toBe(false);

		const snap = collectOptInHarnessFlags({ OMK_READ_DEDUP: "apex", OMK_EFFORT_ENGINE: "v2" });
		expect(snap).toEqual(["OMK_EFFORT_ENGINE"]);

		expect(isApexHarnessCommandEnabled({})).toBe(false);
		expect(isApexHarnessCommandEnabled({ OMK_HARNESS_PROFILE: "apex" })).toBe(true);
		expect(isApexHarnessCommandEnabled({ OMK_HARNESS_COMMAND: "1" })).toBe(true);
		expect(isApexHarnessCommandEnabled({ OMK_HARNESS_PROFILE: "apex", OMK_HARNESS_COMMAND: "0" })).toBe(false);
	});
});
