import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTieredCompactionEnabled } from "../src/core/compaction/tiered-observation-compaction.ts";
import { isContextFoldingEnabled } from "../src/core/context-folding.ts";
import { isCore4LazySchemaEnabled } from "../src/core/core4-lazy-schema.ts";
import { resolveDeliverableGuardMode } from "../src/core/deliverable-guard.ts";
import { isEditOscillationGuardEnabled } from "../src/core/edit-oscillation-guard.ts";
import { resolveFinishCheckExtraTurn, resolveFinishCheckReverify } from "../src/core/finish-check.ts";
import { goalResumePreflightEnabled } from "../src/core/goal-resume-preflight.ts";
import { isGoalCriticEnabled } from "../src/core/goal-verify/independent-critic.ts";
import { isGoalAstAuditEnabled, isGoalTwoStageVerifyEnabled } from "../src/core/goal-verify/index.ts";
import {
	ALL_HARNESS_FLAG_SPECS,
	applyExtendedGlobalHarnessFlagsToEnv,
	EXTENDED_HARNESS_FLAG_SPECS,
	parseExtendedHarnessFlagsSettings,
	resolveConfiguredGlobalHarnessFlagValues,
	resolveExtendedHarnessFlagEnv,
} from "../src/core/harness-flag-extended.ts";
import { collectOptInHarnessFlags } from "../src/core/harness-flag-snapshot.ts";
import { isAutoEscalationEnabled } from "../src/core/harness-loop/index.ts";
import { isHarness2Enabled } from "../src/core/harness2/harness2-extension.ts";
import { isHashlineEditEnabled } from "../src/core/hashline-edit.ts";
import { isL1AfterEditEnabled } from "../src/core/l1-after-edit-trigger.ts";
import { isProgressDiagramEnabled } from "../src/core/progress-diagram.ts";
import { isRepoMapEnabled } from "../src/core/repo-map-pagerank.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { isCouplingGateEnabled } from "../src/core/subagent-coupling-gate.ts";
import { resolveTodoVerify } from "../src/core/todo-state.ts";
import { isToolCircuitBreakerEnabled } from "../src/core/tool-circuit-breaker.ts";
import { isCrossProviderHandoffEnabled, isToolMorphingEnabled } from "../src/core/tool-morphing/index.ts";
import { isToolResultBudgetEnabled } from "../src/core/tool-result-budget.ts";
import { isReadDedupEnabled } from "../src/core/tools/read-dedup.ts";
import { isWorktreeRaceEnabled } from "../src/core/worktree-race.ts";
import { isWplToolGuardEnabled } from "../src/core/wpl-pre-tool-guard-extension.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDirs() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omk-ext-harness-flags-"));
	tempDirs.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".omk"), { recursive: true });
	return { agentDir, cwd };
}

describe("Extended global harnessFlags settings", () => {
	it("stays inert when unset and preserves G0 parity", () => {
		const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
		expect(parseExtendedHarnessFlagsSettings(undefined)).toEqual({});
		expect(resolveExtendedHarnessFlagEnv(undefined, baseEnv)).toBe(baseEnv);
		expect(applyExtendedGlobalHarnessFlagsToEnv(undefined, baseEnv)).toEqual([]);
		expect(Object.keys(baseEnv)).toEqual(["PATH"]);
		expect(ALL_HARNESS_FLAG_SPECS).toHaveLength(40);
	});

	it("activates every extended opt-in flag from global settings.json and ignores project settings.json", () => {
		const { agentDir, cwd } = makeDirs();
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				harnessFlags: {
					readDedup: true,
					toolCircuitBreaker: true,
					editOscillationGuard: true,
					toolResultBudget: true,
					goalResumePreflight: true,
					subagentAdaptorch: "shadow",
					todoVerify: true,
					deliverableGuard: "always",
					finishCheckExtraTurn: true,
					finishCheckReverify: true,
					progressDiagram: "compact",
					paretoHarness: true,
					toolMorphing: true,
					crossProviderHandoff: true,
					autoEscalation: true,
					goalVerifyTwoStage: true,
					goalAstAudit: true,
					core4LazySchema: true,
					tieredCompaction: true,
					couplingGate: true,
					worktreeRace: true,
					harnessV32: true,
					l1AfterEdit: true,
					goalCritic: true,
					wplToolGuard: true,
					repoMap: true,
					contextFolding: true,
					hashlineEdit: true,
					harness2: true,
				},
			}),
		);
		fs.writeFileSync(
			path.join(cwd, ".omk", "settings.json"),
			JSON.stringify({
				harnessFlags: {
					readDedup: false,
					subagentAdaptorch: "enforce",
					toolCircuitBreaker: false,
				},
			}),
		);

		const sm = SettingsManager.create(cwd, agentDir);
		const env = resolveExtendedHarnessFlagEnv(sm.getGlobalSettings().harnessFlags, {});

		expect(isReadDedupEnabled(env)).toBe(true);
		expect(isToolCircuitBreakerEnabled(env)).toBe(true);
		expect(isEditOscillationGuardEnabled(env)).toBe(true);
		expect(isToolResultBudgetEnabled(env)).toBe(true);
		expect(goalResumePreflightEnabled(env)).toBe(true);
		expect(env.OMK_SUBAGENT_ADAPTORCH).toBe("shadow");
		expect(resolveTodoVerify(env.OMK_TODO_VERIFY)).toBe(true);
		expect(resolveDeliverableGuardMode(env.OMK_DELIVERABLE_GUARD)).toBe("always");
		expect(resolveFinishCheckExtraTurn(env.OMK_FINISH_CHECK_EXTRA_TURN)).toBe(true);
		expect(resolveFinishCheckReverify(env.OMK_FINISH_CHECK_REVERIFY)).toBe(true);
		expect(isProgressDiagramEnabled(env)).toBe(true);
		expect(env.OMK_PROGRESS_DIAGRAM).toBe("compact");
		expect(isToolMorphingEnabled(env)).toBe(true);
		expect(isCrossProviderHandoffEnabled(env)).toBe(true);
		expect(isAutoEscalationEnabled(env)).toBe(true);
		expect(isGoalTwoStageVerifyEnabled(env)).toBe(true);
		expect(isGoalAstAuditEnabled(env)).toBe(true);
		expect(isCore4LazySchemaEnabled(env)).toBe(true);
		expect(isTieredCompactionEnabled(env)).toBe(true);
		expect(isCouplingGateEnabled(env)).toBe(true);
		expect(isWorktreeRaceEnabled(env)).toBe(true);
		expect(isL1AfterEditEnabled(env)).toBe(true);
		expect(isGoalCriticEnabled(env)).toBe(true);
		expect(isWplToolGuardEnabled(env)).toBe(true);
		expect(isRepoMapEnabled(env)).toBe(true);
		expect(isContextFoldingEnabled(env)).toBe(true);
		expect(isHashlineEditEnabled(env)).toBe(true);
		expect(isHarness2Enabled(env)).toBe(true);

		const activeSnapshot = collectOptInHarnessFlags(env);
		for (const spec of EXTENDED_HARNESS_FLAG_SPECS) {
			expect(activeSnapshot, spec.envVar).toContain(spec.envVar);
		}
	});

	it("enforces explicit env precedence over global settings and validates boundary inputs", () => {
		const targetEnv: NodeJS.ProcessEnv = {
			OMK_READ_DEDUP: "0",
			OMK_SUBAGENT_ADAPTORCH: "shadow",
		};
		const applied = applyExtendedGlobalHarnessFlagsToEnv(
			{
				readDedup: true,
				subagentAdaptorch: "enforce",
				toolCircuitBreaker: true,
				deliverableGuard: "headless",
				editOscillationGuard: "invalid",
			},
			targetEnv,
		);
		expect(applied).toEqual(["OMK_TOOL_CIRCUIT_BREAKER", "OMK_DELIVERABLE_GUARD"]);
		expect(targetEnv.OMK_READ_DEDUP).toBe("0");
		expect(targetEnv.OMK_SUBAGENT_ADAPTORCH).toBe("shadow");
		expect(targetEnv.OMK_TOOL_CIRCUIT_BREAKER).toBe("1");
		expect(targetEnv.OMK_DELIVERABLE_GUARD).toBe("1");
		expect(targetEnv.OMK_EDIT_OSCILLATION_GUARD).toBeUndefined();

		const configured = resolveConfiguredGlobalHarnessFlagValues({
			frontierHarness: true,
			writeStaleGuard: "enforce",
			readDedup: true,
			subagentAdaptorch: "enforce",
		});
		expect(configured.get("OMK_FRONTIER_HARNESS")).toBe("1");
		expect(configured.get("OMK_WRITE_STALE_GUARD")).toBe("1");
		expect(configured.get("OMK_READ_DEDUP")).toBe("1");
		expect(configured.get("OMK_SUBAGENT_ADAPTORCH")).toBe("enforce");
	});
});
