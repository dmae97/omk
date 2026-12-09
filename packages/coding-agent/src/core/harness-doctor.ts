/**
 * Read-only OMK harness diagnostics (`omk doctor harness [--json] [--model <provider/id>]`).
 *
 * Reports built-in and opt-in harness provenance (`env`, `global-settings`, `default`),
 * resolves model prompt presets and frontier profiles, and flags conflicting settings.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepSeekHarnessModel } from "./deepseek-harness.ts";
import {
	type FrontierEcosystem,
	type FrontierFamilyId,
	type FrontierModelTier,
	type FrontierPruningPolicy,
	resolveEffectiveFrontierPruning,
	resolveFrontierHarness,
	resolveFrontierModelTier,
} from "./frontier-harness/index.ts";
import { ALL_HARNESS_FLAG_SPECS, resolveConfiguredGlobalHarnessFlagValues } from "./harness-flag-extended.ts";
import { resolvePromptPreset } from "./prompt-preset.ts";

export const HARNESS_DOCTOR_SCHEMA_VERSION = "omk-harness-doctor-1" as const;
export type HarnessFlagSource = "env" | "global-settings" | "default";

export interface BuiltinHarnessStatus {
	readonly envVar: string;
	readonly enabled: boolean;
	readonly effectiveValue: string;
	readonly source: "env" | "default";
}

export interface OptInHarnessStatus {
	readonly key: string;
	readonly envVar: string;
	readonly enabled: boolean;
	readonly effectiveValue: string | null;
	readonly source: HarnessFlagSource;
}

export interface ModelHarnessResolution {
	readonly modelRef: string;
	readonly promptPresetId: string | null;
	readonly deepseekHarness: boolean;
	readonly frontier: {
		readonly active: boolean;
		readonly family: FrontierFamilyId;
		readonly ecosystem: FrontierEcosystem;
		readonly tier: FrontierModelTier;
		readonly label: string;
		readonly playbookFilename: string;
		readonly playbookPresent: boolean;
		readonly pruning: FrontierPruningPolicy;
	} | null;
}

export interface HarnessDoctorWarning {
	readonly code: string;
	readonly severity: "warn" | "info";
	readonly message: string;
}

export interface HarnessDoctorReport {
	readonly schemaVersion: typeof HARNESS_DOCTOR_SCHEMA_VERSION;
	readonly summary: {
		readonly builtinActive: number;
		readonly builtinTotal: number;
		readonly optInActive: number;
		readonly optInTotal: number;
		readonly warningCount: number;
	};
	readonly builtins: readonly BuiltinHarnessStatus[];
	readonly optIns: readonly OptInHarnessStatus[];
	readonly modelHarness: ModelHarnessResolution | null;
	readonly warnings: readonly HarnessDoctorWarning[];
}

export interface CollectHarnessDoctorOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly globalHarnessFlags?: unknown;
	readonly agentDir?: string;
	readonly modelRef?: string;
	readonly toolSchedulerSetting?: string;
}

const DISABLING_RE = /^(?:0|false|off|disable|disabled|no)$/i;
const ENABLED_OPT_IN_RE = /^(?:1|true|on|yes|enable|enabled|shadow|enforce|always|compact|full)$/;
const DEFAULT_ON_BUILTINS = [
	"OMK_IDENTICAL_LOOP",
	"OMK_TOOL_PAIR_REPAIR",
	"OMK_DEEPSEEK_HARNESS",
	"OMK_PROMPT_PRESET",
	"OMK_GOAL_CONTROLLER",
	"OMK_GOAL_AUTONOMY",
	"OMK_FINISH_CHECK",
	"OMK_ADAPTIVE_EFFORT",
	"OMK_EDIT_DIAGNOSTICS",
	"OMK_EXEC_TRUNCATE_MIDDLE",
	"OMK_RTK_OUTPUT",
	"OMK_RESPONSE_REASONING_CAP",
	"OMK_SKILL_ADMISSION",
	"OMK_SKILL_AUTO_LOAD",
	"OMK_LANE_READY_QUEUE",
	"OMK_LANE_FAILURE_SCOPE",
	"OMK_PREFIX_BOUNDARY",
] as const;

function parseModelRef(raw: string | undefined): { readonly provider: string; readonly id: string } | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return { provider: "", id: trimmed };
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

function isEffectiveOptInEnabled(envVar: string, value: string | null): boolean {
	if (!value) return false;
	const lower = value.trim().toLowerCase();
	if (DISABLING_RE.test(lower)) return false;
	if (envVar === "OMK_WRITE_STALE_GUARD" || envVar === "OMK_SUBAGENT_ADAPTORCH") {
		return lower === "1" || lower === "shadow" || lower === "enforce";
	}
	return ENABLED_OPT_IN_RE.test(lower);
}

function collectBuiltins(env: NodeJS.ProcessEnv, toolSchedulerSetting?: string): BuiltinHarnessStatus[] {
	const list: BuiltinHarnessStatus[] = DEFAULT_ON_BUILTINS.map((envVar) => {
		const raw = env[envVar]?.trim();
		if (!raw) return { envVar, enabled: true, effectiveValue: "on", source: "default" };
		return { envVar, enabled: !DISABLING_RE.test(raw), effectiveValue: raw, source: "env" };
	});
	const rawSandbox = env.OMK_BASH_SANDBOX?.trim();
	const lowerSandbox = rawSandbox?.toLowerCase();
	const sandboxOff = lowerSandbox === "0" || lowerSandbox === "off" || lowerSandbox === "false";
	list.push(
		!rawSandbox
			? { envVar: "OMK_BASH_SANDBOX", enabled: true, effectiveValue: "enforce", source: "default" }
			: {
					envVar: "OMK_BASH_SANDBOX",
					enabled: !sandboxOff,
					effectiveValue: sandboxOff ? lowerSandbox! : lowerSandbox === "audit" ? "audit" : "enforce",
					source: "env",
				},
	);
	const rawScheduler = env.OMK_TOOL_SCHEDULER?.trim();
	list.push({
		envVar: "OMK_TOOL_SCHEDULER",
		enabled: true,
		effectiveValue: rawScheduler || toolSchedulerSetting?.trim() || "dag-v2",
		source: rawScheduler ? "env" : "default",
	});
	return list;
}

function collectWarnings(
	env: NodeJS.ProcessEnv,
	builtins: ReadonlyMap<string, BuiltinHarnessStatus>,
	optIns: ReadonlyMap<string, OptInHarnessStatus>,
): HarnessDoctorWarning[] {
	const warnings: HarnessDoctorWarning[] = [];
	const on = (map: ReadonlyMap<string, { readonly enabled: boolean }>, k: string) => Boolean(map.get(k)?.enabled);
	const add = (cond: boolean, code: string, severity: "warn" | "info", message: string) => {
		if (cond) warnings.push({ code, severity, message });
	};
	const rawGuard = env.OMK_WRITE_STALE_GUARD?.trim();
	add(
		on(optIns, "OMK_BASH_READONLY_CLAIMS") && builtins.get("OMK_TOOL_SCHEDULER")?.effectiveValue === "waves-v1",
		"bash_readonly_claims_with_waves_v1",
		"warn",
		"OMK_BASH_READONLY_CLAIMS requires dag-v2 (ignored under waves-v1).",
	);
	add(
		on(optIns, "OMK_FRONTIER_HARNESS") && !on(builtins, "OMK_PROMPT_PRESET"),
		"frontier_harness_with_prompt_preset_off",
		"warn",
		"OMK_FRONTIER_HARNESS is on while OMK_PROMPT_PRESET is off; <frontier_harness> guidance is skipped.",
	);
	add(
		on(builtins, "OMK_SKILL_AUTO_LOAD") && !on(builtins, "OMK_SKILL_ADMISSION"),
		"skill_auto_load_without_admission",
		"warn",
		"OMK_SKILL_AUTO_LOAD requires OMK_SKILL_ADMISSION; auto-load will stay inactive.",
	);
	add(
		Boolean(rawGuard && !DISABLING_RE.test(rawGuard) && !isEffectiveOptInEnabled("OMK_WRITE_STALE_GUARD", rawGuard)),
		"write_stale_guard_unrecognized",
		"warn",
		`Unrecognized OMK_WRITE_STALE_GUARD="${rawGuard ?? ""}" falls back to off; use 1, enforce, or shadow.`,
	);
	add(
		on(optIns, "OMK_EDIT_OSCILLATION_GUARD") && !on(optIns, "OMK_FILE_CHECKPOINTS"),
		"edit_oscillation_without_checkpoints",
		"info",
		"Enable OMK_FILE_CHECKPOINTS with OMK_EDIT_OSCILLATION_GUARD for /rewind recovery.",
	);
	add(
		on(optIns, "OMK_FINISH_CHECK_REVERIFY") && !env.OMK_TIME_BUDGET_SEC?.trim(),
		"finish_check_reverify_without_budget",
		"info",
		"OMK_FINISH_CHECK_REVERIFY only triggers in headless runs with OMK_TIME_BUDGET_SEC set.",
	);
	return warnings;
}

export function collectHarnessDoctorReport(options: CollectHarnessDoctorOptions = {}): HarnessDoctorReport {
	const env = options.env ?? process.env;
	const configuredGlobal = resolveConfiguredGlobalHarnessFlagValues(options.globalHarnessFlags);
	const builtins = collectBuiltins(env, options.toolSchedulerSetting);
	const optIns: OptInHarnessStatus[] = ALL_HARNESS_FLAG_SPECS.map((spec) => {
		const envRaw = env[spec.envVar]?.trim();
		const globalVal = envRaw ? null : (configuredGlobal.get(spec.envVar) ?? null);
		const value = envRaw || globalVal;
		const source: HarnessFlagSource = envRaw ? "env" : globalVal !== null ? "global-settings" : "default";
		return {
			key: spec.key,
			envVar: spec.envVar,
			enabled: isEffectiveOptInEnabled(spec.envVar, value),
			effectiveValue: value,
			source,
		};
	});

	const builtinByVar = new Map(builtins.map((entry) => [entry.envVar, entry]));
	const optInByVar = new Map(optIns.map((entry) => [entry.envVar, entry]));
	const parsedModel = parseModelRef(options.modelRef);
	const frontierProfile = parsedModel ? resolveFrontierHarness(parsedModel) : undefined;
	const modelRef = parsedModel
		? parsedModel.provider
			? `${parsedModel.provider}/${parsedModel.id}`
			: parsedModel.id
		: "";
	const modelHarness: ModelHarnessResolution | null = parsedModel
		? {
				modelRef,
				promptPresetId: resolvePromptPreset(modelRef)?.id ?? null,
				deepseekHarness: isDeepSeekHarnessModel(parsedModel),
				frontier: frontierProfile
					? {
							active: optInByVar.get("OMK_FRONTIER_HARNESS")?.enabled ?? false,
							family: frontierProfile.id,
							ecosystem: frontierProfile.ecosystem,
							tier: resolveFrontierModelTier(parsedModel),
							label: frontierProfile.label,
							playbookFilename: frontierProfile.playbookFilename,
							playbookPresent: Boolean(
								options.agentDir && existsSync(join(options.agentDir, frontierProfile.playbookFilename)),
							),
							pruning: resolveEffectiveFrontierPruning(frontierProfile, parsedModel),
						}
					: null,
			}
		: null;
	const warnings = collectWarnings(env, builtinByVar, optInByVar);

	return {
		schemaVersion: HARNESS_DOCTOR_SCHEMA_VERSION,
		summary: {
			builtinActive: builtins.filter((entry) => entry.enabled).length,
			builtinTotal: builtins.length,
			optInActive: optIns.filter((entry) => entry.enabled).length,
			optInTotal: optIns.length,
			warningCount: warnings.length,
		},
		builtins,
		optIns,
		modelHarness,
		warnings,
	};
}
