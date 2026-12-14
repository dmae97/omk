import { resolveToolClaims } from "omk-agent-core";
import { describe, expect, it } from "vitest";
import {
	AgentToolSettingsError,
	MAX_TOOL_CONCURRENCY_ENV,
	resolveAgentToolSettings,
} from "../src/core/agent-tool-settings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

describe("dag-v2 read concurrency and OMK_MAX_TOOL_CONCURRENCY", () => {
	it("defaults to concurrency 4 (G0 parity) and supports OMK_MAX_TOOL_CONCURRENCY clamped to 16", () => {
		const sm = SettingsManager.inMemory();
		expect(resolveAgentToolSettings(sm, {})).toMatchObject({
			toolScheduler: "dag-v2",
			maxToolConcurrency: 4,
			allowReadOnlyBashClaims: false,
		});
		expect(resolveAgentToolSettings(sm, { [MAX_TOOL_CONCURRENCY_ENV]: "6" }).maxToolConcurrency).toBe(6);
		expect(resolveAgentToolSettings(sm, { [MAX_TOOL_CONCURRENCY_ENV]: "32" }).maxToolConcurrency).toBe(16);
		expect(resolveAgentToolSettings(sm, { OMK_HARNESS_V32: "1" }).allowReadOnlyBashClaims).toBe(true);
		expect(
			resolveAgentToolSettings(sm, { OMK_HARNESS_V32: "1", OMK_BASH_READONLY_CLAIMS: "0" }).allowReadOnlyBashClaims,
		).toBe(false);
		expect(() => resolveAgentToolSettings(sm, { [MAX_TOOL_CONCURRENCY_ENV]: "0" })).toThrow(AgentToolSettingsError);
	});

	it("classifies explore and diagnostics as path-scoped read-only claims so they run parallel in dag-v2", () => {
		for (const toolName of ["read", "grep", "find", "ls", "explore", "diagnostics"]) {
			const res = resolveToolClaims({ name: toolName, arguments: { path: "src/core" } }, { cwd: "/repo" });
			expect(res.kind).toBe("claims");
			if (res.kind === "claims") {
				expect(res.claims).toHaveLength(1);
				expect(res.claims[0]).toMatchObject({ kind: "path", access: "read" });
			}
		}
	});
});
