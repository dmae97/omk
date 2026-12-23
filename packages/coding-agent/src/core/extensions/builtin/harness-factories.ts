import { createPstackWorkflowExtension } from "../../pstack-workflow-extension.ts";
import { RUN_LOG_ROLE_ENV } from "../../run-log.ts";
import type { ExtensionFactory } from "../types.ts";
import deepseekHarness from "./deepseek-harness.ts";
import deliverableGuard from "./deliverable-guard.ts";
import finishCheck from "./finish-check.ts";
import goalController from "./goal-controller.ts";
import identicalLoop from "./identical-loop.ts";
import { createMetacogExtension } from "./metacog.ts";
import promptPreset from "./prompt-preset.ts";
import toolPairRepair from "./tool-pair-repair.ts";

export interface HarnessFactoryEntry {
	readonly factory: ExtensionFactory;
	readonly path: string;
	/** Environment variable that turns this built-in off when set to a disabling value. */
	readonly envVar: string;
	/** A worker session loads what this returns instead (nothing for `undefined`). Omitted: same as the lead. */
	readonly worker?: (env: NodeJS.ProcessEnv) => ExtensionFactory | undefined;
}

/** Settings that describe the lead's own run; a worker shares the process but not that run. */
const LEAD_RUN_VARS = [
	"OMK_TIME_BUDGET_SEC",
	"OMK_FINISH_CHECK_SNAPSHOT_DIR",
	"OMK_FINISH_CHECK_SNAPSHOT_TIMEOUT_SEC",
	"OMK_FINISH_CHECK_REVERIFY",
	"OMK_TODO_VERIFY",
];

const leadOnly = (): undefined => undefined;

/** Workers get the verification turn only when `OMK_FINISH_CHECK_WORKERS` asks for it. */
function workerFinishCheck(env: NodeJS.ProcessEnv): ExtensionFactory | undefined {
	const mode = env.OMK_FINISH_CHECK_WORKERS?.trim();
	if (!mode) return undefined;
	const workerEnv: NodeJS.ProcessEnv = { ...env, OMK_FINISH_CHECK: mode, [RUN_LOG_ROLE_ENV]: "worker" };
	for (const name of LEAD_RUN_VARS) delete workerEnv[name];
	return (omk) => finishCheck(omk, { env: workerEnv, readBudget: () => undefined });
}

const outputGuard: ExtensionFactory = (omk) => deliverableGuard(omk);
const leadCheck: ExtensionFactory = (omk) => finishCheck(omk);

/** Built-in harness extensions loaded after user extensions, in this order. */
export const HARNESS_FACTORIES: readonly HarnessFactoryEntry[] = [
	{ factory: identicalLoop, path: "<builtin:identical-loop>", envVar: "OMK_IDENTICAL_LOOP" },
	{ factory: toolPairRepair, path: "<builtin:tool-pair-repair>", envVar: "OMK_TOOL_PAIR_REPAIR" },
	{ factory: deepseekHarness, path: "<builtin:deepseek-harness>", envVar: "OMK_DEEPSEEK_HARNESS" },
	{ factory: promptPreset, path: "<builtin:prompt-preset>", envVar: "OMK_PROMPT_PRESET" },
	{ factory: goalController, path: "<builtin:goal-controller>", envVar: "OMK_GOAL_CONTROLLER", worker: leadOnly },
	// Before finish-check, so a file restored at settle is in place for the verification turn (spec 034).
	{ factory: outputGuard, path: "<builtin:deliverable-guard>", envVar: "OMK_DELIVERABLE_GUARD", worker: leadOnly },
	{ factory: leadCheck, path: "<builtin:finish-check>", envVar: "OMK_FINISH_CHECK", worker: workerFinishCheck },
	{ factory: createPstackWorkflowExtension(), path: "<builtin:pstack-workflow>", envVar: "OMK_PSTACK_WORKFLOW" },
	{ factory: createMetacogExtension(), path: "<builtin:metacog>", envVar: "OMK_METACOG" },
];
