/**
 * Global-only settings contract for opt-in OMK harness flags.
 *
 * Precedence: explicit environment variable > global `~/.omk/agent/settings.json` > default off.
 * Project `.omk/settings.json` values are never read, preserving the untrusted-repo boundary
 * and G0 flag-off byte parity when unset.
 */

export type WriteStaleGuardSetting = false | "shadow" | "enforce";

export interface HarnessFlagsSettings {
	readonly editFuzzyMatch?: boolean;
	readonly writeStaleGuard?: WriteStaleGuardSetting;
	readonly compactMaskStaleToolOutput?: boolean;
	readonly compactStateSections?: boolean;
	readonly compactKeepUserMessages?: boolean;
	readonly overflowEmergencyShed?: boolean;
	readonly fileCheckpoints?: boolean;
	readonly toolSearch?: boolean;
	readonly bashSandboxProtectPaths?: boolean;
	readonly bashReadonlyClaims?: boolean;
	readonly frontierHarness?: boolean;
}

export type HarnessFlagKey = keyof HarnessFlagsSettings;
type BooleanHarnessFlagKey = Exclude<HarnessFlagKey, "writeStaleGuard">;

export type HarnessFlagSpec =
	| {
			readonly key: BooleanHarnessFlagKey;
			readonly envVar: string;
			readonly kind: "boolean";
	  }
	| {
			readonly key: "writeStaleGuard";
			readonly envVar: string;
			readonly kind: "write-stale-guard";
	  };

export const HARNESS_FLAG_SPECS: readonly HarnessFlagSpec[] = Object.freeze([
	{ key: "editFuzzyMatch", envVar: "OMK_EDIT_FUZZY_MATCH", kind: "boolean" },
	{ key: "writeStaleGuard", envVar: "OMK_WRITE_STALE_GUARD", kind: "write-stale-guard" },
	{ key: "compactMaskStaleToolOutput", envVar: "OMK_COMPACT_MASK_STALE_TOOL_OUTPUT", kind: "boolean" },
	{ key: "compactStateSections", envVar: "OMK_COMPACT_STATE_SECTIONS", kind: "boolean" },
	{ key: "compactKeepUserMessages", envVar: "OMK_COMPACT_KEEP_USER_MESSAGES", kind: "boolean" },
	{ key: "overflowEmergencyShed", envVar: "OMK_OVERFLOW_EMERGENCY_SHED", kind: "boolean" },
	{ key: "fileCheckpoints", envVar: "OMK_FILE_CHECKPOINTS", kind: "boolean" },
	{ key: "toolSearch", envVar: "OMK_TOOL_SEARCH", kind: "boolean" },
	{ key: "bashSandboxProtectPaths", envVar: "OMK_BASH_SANDBOX_PROTECT_PATHS", kind: "boolean" },
	{ key: "bashReadonlyClaims", envVar: "OMK_BASH_READONLY_CLAIMS", kind: "boolean" },
	{ key: "frontierHarness", envVar: "OMK_FRONTIER_HARNESS", kind: "boolean" },
]);

function parseWriteStaleGuardSetting(value: unknown): WriteStaleGuardSetting | undefined {
	if (value === false || value === "off") return false;
	if (value === "shadow") return "shadow";
	if (value === true || value === "enforce" || value === "1") return "enforce";
	return undefined;
}

/** Validate untrusted JSON at the settings boundary; unknown or invalid entries are dropped. */
export function parseHarnessFlagsSettings(raw: unknown): HarnessFlagsSettings {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const record = raw as Record<string, unknown>;
	const out: { -readonly [K in HarnessFlagKey]?: HarnessFlagsSettings[K] } = {};
	for (const spec of HARNESS_FLAG_SPECS) {
		const value = record[spec.key];
		if (value === undefined) continue;
		if (spec.kind === "write-stale-guard") {
			const parsed = parseWriteStaleGuardSetting(value);
			if (parsed !== undefined) out.writeStaleGuard = parsed;
		} else if (typeof value === "boolean") {
			out[spec.key] = value;
		}
	}
	return out;
}

function serializeFlagValue(spec: HarnessFlagSpec, value: HarnessFlagsSettings[HarnessFlagKey]): string | undefined {
	if (spec.kind === "write-stale-guard") {
		if (value === "shadow") return "shadow";
		if (value === "enforce") return "1";
		return undefined;
	}
	return value === true ? "1" : undefined;
}

function hasExplicitEnvValue(env: NodeJS.ProcessEnv, name: string): boolean {
	const raw = env[name];
	return typeof raw === "string" && raw.trim().length > 0;
}

/**
 * Pure derived env view applying global `harnessFlags` without mutating `baseEnv`.
 * Returns `baseEnv` unchanged when no global flags are active.
 */
export function resolveHarnessFlagEnv(
	settings: HarnessFlagsSettings | undefined,
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	if (!settings) return baseEnv;
	let derived: NodeJS.ProcessEnv | undefined;
	for (const spec of HARNESS_FLAG_SPECS) {
		if (hasExplicitEnvValue(baseEnv, spec.envVar)) continue;
		const serialized = serializeFlagValue(spec, settings[spec.key]);
		if (serialized === undefined) continue;
		derived ??= { ...baseEnv };
		derived[spec.envVar] = serialized;
	}
	return derived ?? baseEnv;
}

/**
 * Apply global `harnessFlags` to unset slots of `targetEnv` at CLI startup.
 * Explicit environment variables always take precedence; disabled/unset entries leave `targetEnv` untouched.
 */
export function applyGlobalHarnessFlagsToEnv(
	settings: HarnessFlagsSettings | undefined,
	targetEnv: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	if (!settings) return [];
	const applied: string[] = [];
	for (const spec of HARNESS_FLAG_SPECS) {
		if (hasExplicitEnvValue(targetEnv, spec.envVar)) continue;
		const serialized = serializeFlagValue(spec, settings[spec.key]);
		if (serialized === undefined) continue;
		targetEnv[spec.envVar] = serialized;
		applied.push(spec.envVar);
	}
	return applied;
}
