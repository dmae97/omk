import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isCompactionKeepUserMessagesEnabled,
	isCompactionStateSectionsEnabled,
} from "../src/core/compaction/compaction-candidates.ts";
import { isOverflowEmergencyShedEnabled } from "../src/core/compaction/emergency-shed.ts";
import { isObservationMaskingEnabled } from "../src/core/compaction/observation-masking.ts";
import { isFileCheckpointsEnabled } from "../src/core/file-checkpoint-types.ts";
import { isFrontierHarnessEnabled } from "../src/core/frontier-harness/frontier-harness-resolver.ts";
import {
	applyGlobalHarnessFlagsToEnv,
	HARNESS_FLAG_SPECS,
	parseHarnessFlagsSettings,
	resolveHarnessFlagEnv,
} from "../src/core/harness-flag-settings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { isToolSearchEnabled } from "../src/core/tool-search.ts";
import { isEditFuzzyMatchEnabled } from "../src/core/tools/edit-stage-match.ts";
import { resolveWriteStaleGuardMode } from "../src/core/tools/file-read-ledger.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDirs() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omk-harness-flags-"));
	tempDirs.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".omk"), { recursive: true });
	return { agentDir, cwd };
}

describe("Global harnessFlags settings", () => {
	it("defaults off and leaves process env untouched when unset (G0 parity)", () => {
		const { agentDir, cwd } = makeDirs();
		const sm = SettingsManager.create(cwd, agentDir);
		const flags = sm.getHarnessFlags();
		expect(flags).toEqual({});

		const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
		expect(resolveHarnessFlagEnv(flags, baseEnv)).toBe(baseEnv);
		expect(applyGlobalHarnessFlagsToEnv(flags, baseEnv)).toEqual([]);
		expect(Object.keys(baseEnv)).toEqual(["PATH"]);
	});

	it("activates downstream harness flag readers from global settings.json and ignores project settings.json", () => {
		const { agentDir, cwd } = makeDirs();
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				harnessFlags: {
					editFuzzyMatch: true,
					writeStaleGuard: "shadow",
					compactMaskStaleToolOutput: true,
					compactStateSections: true,
					compactKeepUserMessages: true,
					overflowEmergencyShed: true,
					fileCheckpoints: true,
					toolSearch: true,
					bashSandboxProtectPaths: true,
					bashReadonlyClaims: true,
					frontierHarness: true,
				},
			}),
		);
		fs.writeFileSync(
			path.join(cwd, ".omk", "settings.json"),
			JSON.stringify({
				harnessFlags: {
					editFuzzyMatch: false,
					writeStaleGuard: "enforce",
					frontierHarness: false,
				},
			}),
		);

		const sm = SettingsManager.create(cwd, agentDir);
		const flags = sm.getHarnessFlags();
		const env = resolveHarnessFlagEnv(flags, {});

		expect(isEditFuzzyMatchEnabled(env)).toBe(true);
		expect(resolveWriteStaleGuardMode(env)).toBe("shadow");
		expect(isObservationMaskingEnabled(env)).toBe(true);
		expect(isCompactionStateSectionsEnabled(env)).toBe(true);
		expect(isCompactionKeepUserMessagesEnabled(env)).toBe(true);
		expect(isOverflowEmergencyShedEnabled(env)).toBe(true);
		expect(isFileCheckpointsEnabled(env)).toBe(true);
		expect(isToolSearchEnabled(env)).toBe(true);
		expect(env.OMK_BASH_SANDBOX_PROTECT_PATHS).toBe("1");
		expect(env.OMK_BASH_READONLY_CLAIMS).toBe("1");
		expect(isFrontierHarnessEnabled(env)).toBe(true);

		const onlyProject = makeDirs();
		fs.writeFileSync(
			path.join(onlyProject.cwd, ".omk", "settings.json"),
			JSON.stringify({ harnessFlags: { frontierHarness: true, fileCheckpoints: true } }),
		);
		const smProj = SettingsManager.create(onlyProject.cwd, onlyProject.agentDir);
		expect(smProj.getHarnessFlags()).toEqual({});
	});

	it("gives explicit environment variables strict precedence over global settings.json", () => {
		const targetEnv: NodeJS.ProcessEnv = {
			OMK_FRONTIER_HARNESS: "0",
			OMK_WRITE_STALE_GUARD: "shadow",
		};
		const applied = applyGlobalHarnessFlagsToEnv(
			{
				frontierHarness: true,
				writeStaleGuard: "enforce",
				fileCheckpoints: true,
				toolSearch: false,
			},
			targetEnv,
		);

		expect(applied).toEqual(["OMK_FILE_CHECKPOINTS"]);
		expect(targetEnv.OMK_FRONTIER_HARNESS).toBe("0");
		expect(isFrontierHarnessEnabled(targetEnv)).toBe(false);
		expect(targetEnv.OMK_WRITE_STALE_GUARD).toBe("shadow");
		expect(resolveWriteStaleGuardMode(targetEnv)).toBe("shadow");
		expect(targetEnv.OMK_FILE_CHECKPOINTS).toBe("1");
		expect(targetEnv.OMK_TOOL_SEARCH).toBeUndefined();
	});

	it("validates settings at the boundary and persists updates through SettingsManager.setHarnessFlags", async () => {
		expect(
			parseHarnessFlagsSettings({
				editFuzzyMatch: "yes",
				writeStaleGuard: "bogus",
				fileCheckpoints: true,
				unknownFlag: true,
			}),
		).toEqual({ fileCheckpoints: true });
		expect(parseHarnessFlagsSettings("not-an-object")).toEqual({});
		expect(HARNESS_FLAG_SPECS).toHaveLength(11);

		const { agentDir, cwd } = makeDirs();
		const sm = SettingsManager.create(cwd, agentDir);
		sm.setHarnessFlags({ frontierHarness: true, writeStaleGuard: "enforce" });
		await sm.flush();
		const reloaded = SettingsManager.create(cwd, agentDir);
		expect(reloaded.getHarnessFlags()).toEqual({ frontierHarness: true, writeStaleGuard: "enforce" });
		const env = resolveHarnessFlagEnv(reloaded.getHarnessFlags(), {});
		expect(resolveWriteStaleGuardMode(env)).toBe("enforce");
	});
});
