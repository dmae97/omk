/**
 * Global-only settings bridge for extended opt-in OMK harness flags beyond `HARNESS_FLAG_SPECS`.
 *
 * Precedence matches `harness-flag-settings.ts`: explicit environment variable >
 * global `~/.omk/agent/settings.json` `harnessFlags` > default off. Project settings are ignored.
 */

import { HARNESS_FLAG_SPECS, type HarnessFlagSpec, parseHarnessFlagsSettings } from "./harness-flag-settings.ts";

export type ShadowEnforceSetting = false | "shadow" | "enforce";
export type DeliverableGuardSetting = false | true | "always";
export type ProgressDiagramSetting = false | true | "compact" | "full";

export interface ExtendedHarnessFlagsSettings {
	readonly readDedup?: boolean;
	readonly toolCircuitBreaker?: boolean;
	readonly editOscillationGuard?: boolean;
	readonly toolResultBudget?: boolean;
	readonly goalResumePreflight?: boolean;
	readonly subagentAdaptorch?: ShadowEnforceSetting;
	readonly todoVerify?: boolean;
	readonly deliverableGuard?: DeliverableGuardSetting;
	readonly finishCheckExtraTurn?: boolean;
	readonly finishCheckReverify?: boolean;
	readonly progressDiagram?: ProgressDiagramSetting;
	readonly paretoHarness?: boolean;
	readonly toolMorphing?: boolean;
	readonly crossProviderHandoff?: boolean;
	readonly autoEscalation?: boolean;
	readonly goalVerifyTwoStage?: boolean;
	readonly goalAstAudit?: boolean;
	readonly core4LazySchema?: boolean;
	readonly tieredCompaction?: boolean;
	readonly couplingGate?: boolean;
	readonly worktreeRace?: boolean;
	readonly harnessV32?: boolean;
	readonly l1AfterEdit?: boolean;
	readonly goalCritic?: boolean;
	readonly wplToolGuard?: boolean;
	readonly repoMap?: boolean;
	readonly contextFolding?: boolean;
	readonly hashlineEdit?: boolean;
	readonly harness2?: boolean;
}

export type ExtendedHarnessFlagKey = keyof ExtendedHarnessFlagsSettings;
type BooleanExtendedKey = Exclude<ExtendedHarnessFlagKey, "subagentAdaptorch" | "deliverableGuard" | "progressDiagram">;

export type ExtendedHarnessFlagSpec =
	| {
			readonly key: BooleanExtendedKey;
			readonly envVar: string;
			readonly kind: "boolean";
	  }
	| {
			readonly key: "subagentAdaptorch";
			readonly envVar: string;
			readonly kind: "shadow-enforce";
	  }
	| {
			readonly key: "deliverableGuard";
			readonly envVar: string;
			readonly kind: "deliverable-guard";
	  }
	| {
			readonly key: "progressDiagram";
			readonly envVar: string;
			readonly kind: "progress-diagram";
	  };

export type AnyHarnessFlagSpec = HarnessFlagSpec | ExtendedHarnessFlagSpec;

export const EXTENDED_HARNESS_FLAG_SPECS: readonly ExtendedHarnessFlagSpec[] = Object.freeze([
	{ key: "readDedup", envVar: "OMK_READ_DEDUP", kind: "boolean" },
	{ key: "toolCircuitBreaker", envVar: "OMK_TOOL_CIRCUIT_BREAKER", kind: "boolean" },
	{ key: "editOscillationGuard", envVar: "OMK_EDIT_OSCILLATION_GUARD", kind: "boolean" },
	{ key: "toolResultBudget", envVar: "OMK_TOOL_RESULT_BUDGET", kind: "boolean" },
	{ key: "goalResumePreflight", envVar: "OMK_GOAL_RESUME_PREFLIGHT", kind: "boolean" },
	{ key: "subagentAdaptorch", envVar: "OMK_SUBAGENT_ADAPTORCH", kind: "shadow-enforce" },
	{ key: "todoVerify", envVar: "OMK_TODO_VERIFY", kind: "boolean" },
	{ key: "deliverableGuard", envVar: "OMK_DELIVERABLE_GUARD", kind: "deliverable-guard" },
	{ key: "finishCheckExtraTurn", envVar: "OMK_FINISH_CHECK_EXTRA_TURN", kind: "boolean" },
	{ key: "finishCheckReverify", envVar: "OMK_FINISH_CHECK_REVERIFY", kind: "boolean" },
	{ key: "progressDiagram", envVar: "OMK_PROGRESS_DIAGRAM", kind: "progress-diagram" },
	{ key: "paretoHarness", envVar: "OMK_PARETO_HARNESS", kind: "boolean" },
	{ key: "toolMorphing", envVar: "OMK_TOOL_MORPHING", kind: "boolean" },
	{ key: "crossProviderHandoff", envVar: "OMK_CROSS_PROVIDER_HANDOFF", kind: "boolean" },
	{ key: "autoEscalation", envVar: "OMK_AUTO_ESCALATION", kind: "boolean" },
	{ key: "goalVerifyTwoStage", envVar: "OMK_GOAL_VERIFY_TWO_STAGE", kind: "boolean" },
	{ key: "goalAstAudit", envVar: "OMK_GOAL_AST_AUDIT", kind: "boolean" },
	{ key: "core4LazySchema", envVar: "OMK_CORE4_LAZY_SCHEMA", kind: "boolean" },
	{ key: "tieredCompaction", envVar: "OMK_TIERED_COMPACTION", kind: "boolean" },
	{ key: "couplingGate", envVar: "OMK_COUPLING_GATE", kind: "boolean" },
	{ key: "worktreeRace", envVar: "OMK_WORKTREE_RACE", kind: "boolean" },
	{ key: "harnessV32", envVar: "OMK_HARNESS_V32", kind: "boolean" },
	{ key: "l1AfterEdit", envVar: "OMK_L1_AFTER_EDIT", kind: "boolean" },
	{ key: "goalCritic", envVar: "OMK_GOAL_CRITIC", kind: "boolean" },
	{ key: "wplToolGuard", envVar: "OMK_WPL_TOOL_GUARD", kind: "boolean" },
	{ key: "repoMap", envVar: "OMK_REPO_MAP", kind: "boolean" },
	{ key: "contextFolding", envVar: "OMK_CONTEXT_FOLDING", kind: "boolean" },
	{ key: "hashlineEdit", envVar: "OMK_HASHLINE_EDIT", kind: "boolean" },
	{ key: "harness2", envVar: "OMK_HARNESS2", kind: "boolean" },
]);

export const ALL_HARNESS_FLAG_SPECS: readonly AnyHarnessFlagSpec[] = Object.freeze([
	...HARNESS_FLAG_SPECS,
	...EXTENDED_HARNESS_FLAG_SPECS,
]);

function parseShadowEnforce(value: unknown): ShadowEnforceSetting | undefined {
	if (value === false || value === "off") return false;
	if (value === "shadow") return "shadow";
	if (value === true || value === "enforce" || value === "1") return "enforce";
	return undefined;
}

function parseDeliverableGuard(value: unknown): DeliverableGuardSetting | undefined {
	if (value === false || value === "off") return false;
	if (value === true || value === "headless" || value === "1") return true;
	if (value === "always") return "always";
	return undefined;
}

function parseProgressDiagram(value: unknown): ProgressDiagramSetting | undefined {
	if (value === false || value === "off") return false;
	if (value === true || value === "1") return true;
	if (value === "compact" || value === "full") return value;
	return undefined;
}

/** Validate extended opt-in harness flags from untrusted JSON; unknown or invalid entries are dropped. */
export function parseExtendedHarnessFlagsSettings(raw: unknown): ExtendedHarnessFlagsSettings {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const record = raw as Record<string, unknown>;
	const out: { -readonly [K in ExtendedHarnessFlagKey]?: ExtendedHarnessFlagsSettings[K] } = {};
	for (const spec of EXTENDED_HARNESS_FLAG_SPECS) {
		const value = record[spec.key];
		if (value === undefined) continue;
		if (spec.kind === "shadow-enforce") {
			const parsed = parseShadowEnforce(value);
			if (parsed !== undefined) out.subagentAdaptorch = parsed;
		} else if (spec.kind === "deliverable-guard") {
			const parsed = parseDeliverableGuard(value);
			if (parsed !== undefined) out.deliverableGuard = parsed;
		} else if (spec.kind === "progress-diagram") {
			const parsed = parseProgressDiagram(value);
			if (parsed !== undefined) out.progressDiagram = parsed;
		} else if (typeof value === "boolean") {
			out[spec.key] = value;
		}
	}
	return out;
}

function serializeFlagValue(spec: AnyHarnessFlagSpec, value: unknown): string | undefined {
	if (spec.kind === "write-stale-guard") return value === "shadow" ? "shadow" : value === "enforce" ? "1" : undefined;
	if (spec.kind === "shadow-enforce") return value === "shadow" || value === "enforce" ? value : undefined;
	if (spec.kind === "deliverable-guard") return value === "always" ? "always" : value === true ? "1" : undefined;
	if (spec.kind === "progress-diagram") {
		if (value === "compact") return "compact";
		return value === true || value === "full" ? "1" : undefined;
	}
	return value === true ? "1" : undefined;
}

function hasExplicitEnv(env: NodeJS.ProcessEnv, name: string): boolean {
	const raw = env[name];
	return typeof raw === "string" && raw.trim().length > 0;
}

export const PARETO_BUNDLE_SUB_ENV_VARS: ReadonlySet<string> = new Set([
	"OMK_TOOL_MORPHING",
	"OMK_CROSS_PROVIDER_HANDOFF",
	"OMK_AUTO_ESCALATION",
	"OMK_GOAL_VERIFY_TWO_STAGE",
	"OMK_GOAL_AST_AUDIT",
	"OMK_CORE4_LAZY_SCHEMA",
	"OMK_TIERED_COMPACTION",
	"OMK_COUPLING_GATE",
	"OMK_WORKTREE_RACE",
]);

export const HARNESS_V32_BUNDLE_SUB_ENV_VARS: ReadonlySet<string> = new Set([
	"OMK_BASH_READONLY_CLAIMS",
	"OMK_L1_AFTER_EDIT",
	"OMK_GOAL_CRITIC",
	"OMK_WPL_TOOL_GUARD",
	"OMK_REPO_MAP",
	"OMK_CONTEXT_FOLDING",
	"OMK_HASHLINE_EDIT",
]);

function serializeConfiguredFlag(spec: AnyHarnessFlagSpec, rawMap: Record<string, unknown>): string | undefined {
	const value = rawMap[spec.key];
	if (
		value === false &&
		((rawMap.paretoHarness === true && PARETO_BUNDLE_SUB_ENV_VARS.has(spec.envVar)) ||
			(rawMap.harnessV32 === true && HARNESS_V32_BUNDLE_SUB_ENV_VARS.has(spec.envVar)))
	) {
		return "0";
	}
	return serializeFlagValue(spec, value);
}

/** Pure derived env view applying extended global `harnessFlags` without mutating `baseEnv`. */
export function resolveExtendedHarnessFlagEnv(
	raw: unknown,
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const rawMap = parseExtendedHarnessFlagsSettings(raw) as Record<string, unknown>;
	let derived: NodeJS.ProcessEnv | undefined;
	for (const spec of EXTENDED_HARNESS_FLAG_SPECS) {
		if (hasExplicitEnv(baseEnv, spec.envVar)) continue;
		const serialized = serializeConfiguredFlag(spec, rawMap);
		if (serialized === undefined) continue;
		derived ??= { ...baseEnv };
		derived[spec.envVar] = serialized;
	}
	return derived ?? baseEnv;
}

/** Apply extended global `harnessFlags` to unset slots of `targetEnv` (explicit env always wins). */
export function applyExtendedGlobalHarnessFlagsToEnv(
	raw: unknown,
	targetEnv: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	const rawMap = parseExtendedHarnessFlagsSettings(raw) as Record<string, unknown>;
	const applied: string[] = [];
	for (const spec of EXTENDED_HARNESS_FLAG_SPECS) {
		if (hasExplicitEnv(targetEnv, spec.envVar)) continue;
		const serialized = serializeConfiguredFlag(spec, rawMap);
		if (serialized === undefined) continue;
		targetEnv[spec.envVar] = serialized;
		applied.push(spec.envVar);
	}
	return applied;
}

const BUNDLE_EXPANSIONS: readonly (readonly [string, ReadonlySet<string>])[] = [
	["OMK_PARETO_HARNESS", PARETO_BUNDLE_SUB_ENV_VARS],
	["OMK_HARNESS_V32", HARNESS_V32_BUNDLE_SUB_ENV_VARS],
];

/** Resolve effective opt-in value and provenance, expanding `OMK_PARETO_HARNESS=1` and `OMK_HARNESS_V32=1` across unset sub-flags. */
export function resolveEffectiveOptInFlag(
	envVar: string,
	env: NodeJS.ProcessEnv,
	configuredGlobal: ReadonlyMap<string, string>,
): { readonly effectiveValue: string | null; readonly source: "env" | "global-settings" | "default" } {
	const envRaw = env[envVar]?.trim();
	if (envRaw) return { effectiveValue: envRaw, source: "env" };
	const globalVal = configuredGlobal.get(envVar) ?? null;
	if (globalVal !== null) return { effectiveValue: globalVal, source: "global-settings" };
	for (const [bundleVar, subVars] of BUNDLE_EXPANSIONS) {
		if (!subVars.has(envVar)) continue;
		const bundleEnv = env[bundleVar]?.trim();
		if (bundleEnv === "1") return { effectiveValue: "1", source: "env" };
		if (!bundleEnv && configuredGlobal.get(bundleVar) === "1")
			return { effectiveValue: "1", source: "global-settings" };
	}
	return { effectiveValue: null, source: "default" };
}

/** Parse both core and extended global `harnessFlags` into one sanitized map of envVar -> serialized value. */
export function resolveConfiguredGlobalHarnessFlagValues(raw: unknown): ReadonlyMap<string, string> {
	const merged: Record<string, unknown> = {
		...parseHarnessFlagsSettings(raw),
		...parseExtendedHarnessFlagsSettings(raw),
	};
	const values = new Map<string, string>();
	for (const spec of ALL_HARNESS_FLAG_SPECS) {
		const serialized = serializeConfiguredFlag(spec, merged);
		if (serialized !== undefined) values.set(spec.envVar, serialized);
	}
	return values;
}
