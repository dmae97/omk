/**
 * Single registry for opt-in OMK harness extensions loaded by `sdk.ts` and
 * `agent-session-services.ts`. Returns an empty array when all flags are off
 * so G0 default sessions register zero extra handlers.
 */

import { isTuiIdePluginEnabled } from "../modes/interactive/tui-ide-plugin.ts";
import { createEditOscillationExtension } from "./edit-oscillation-extension.ts";
import { EDIT_OSCILLATION_GUARD_ENV, isEditOscillationGuardEnabled } from "./edit-oscillation-guard.ts";
import type { ExtensionFactory } from "./extensions/types.ts";
import { createFileCheckpointsExtension } from "./file-checkpoint-extension.ts";
import { FILE_CHECKPOINTS_ENV, isFileCheckpointsEnabled } from "./file-checkpoint-types.ts";
import { AUTO_ESCALATION_ENV, isAutoEscalationEnabled } from "./harness-loop/escalation-controller.ts";
import { createHarness2Extension, HARNESS2_ENV, isHarness2Enabled } from "./harness2/harness2-extension.ts";
import { isProgressDiagramEnabled, PROGRESS_DIAGRAM_ENV } from "./progress-diagram.ts";
import { createProgressDiagramExtension } from "./progress-diagram-extension.ts";
import { isToolCircuitBreakerEnabled, TOOL_CIRCUIT_BREAKER_ENV } from "./tool-circuit-breaker.ts";
import { createToolCircuitBreakerExtension } from "./tool-circuit-breaker-extension.ts";
import { isToolResultBudgetEnabled, TOOL_RESULT_BUDGET_ENV } from "./tool-result-budget.ts";
import { createToolResultBudgetExtension } from "./tool-result-budget-extension.ts";

export interface OptInHarnessExtensionSpec {
	readonly envVar: string;
	readonly isEnabled: (env: NodeJS.ProcessEnv) => boolean;
	readonly create: (env: NodeJS.ProcessEnv) => ExtensionFactory;
	/** Acts for the lead session, so a worker never loads it. */
	readonly leadOnly?: boolean;
}

export const OPT_IN_HARNESS_EXTENSION_SPECS: readonly OptInHarnessExtensionSpec[] = Object.freeze([
	{
		envVar: FILE_CHECKPOINTS_ENV,
		isEnabled: isFileCheckpointsEnabled,
		create: (env) => createFileCheckpointsExtension({ env }),
	},
	{
		envVar: TOOL_CIRCUIT_BREAKER_ENV,
		isEnabled: isToolCircuitBreakerEnabled,
		create: (env) => createToolCircuitBreakerExtension({ env }),
	},
	{
		envVar: EDIT_OSCILLATION_GUARD_ENV,
		isEnabled: isEditOscillationGuardEnabled,
		create: (env) => createEditOscillationExtension({ env }),
	},
	{
		envVar: TOOL_RESULT_BUDGET_ENV,
		isEnabled: isToolResultBudgetEnabled,
		create: (env) => createToolResultBudgetExtension({ env }),
	},
	{
		envVar: PROGRESS_DIAGRAM_ENV,
		isEnabled: (env) => isTuiIdePluginEnabled(env) && isProgressDiagramEnabled(env),
		create: (env) => createProgressDiagramExtension({ env }),
	},
	{
		envVar: AUTO_ESCALATION_ENV,
		isEnabled: isAutoEscalationEnabled,
		// Imported on use: it reads commands with the phase classifier, which a session without it never loads.
		create: (env) => async (omk) => {
			const { createAutoEscalationExtension } = await import("./harness-loop/escalation-extension.ts");
			await createAutoEscalationExtension({ env })(omk);
		},
		leadOnly: true,
	},
	{
		envVar: HARNESS2_ENV,
		isEnabled: isHarness2Enabled,
		create: (env) => createHarness2Extension({ env }),
	},
]);

export function collectOptInHarnessExtensions(
	env: NodeJS.ProcessEnv = process.env,
	worker = false,
): ExtensionFactory[] {
	const factories: ExtensionFactory[] = [];
	for (const spec of OPT_IN_HARNESS_EXTENSION_SPECS) {
		if (spec.isEnabled(env) && !(worker && spec.leadOnly)) factories.push(spec.create(env));
	}
	return factories;
}
