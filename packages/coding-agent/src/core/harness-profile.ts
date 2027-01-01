/**
 * Unified Apex Harness profile resolver and `settings.harnessFlags` bridge.
 *
 * Strict precedence (highest wins):
 *   1. Explicit process env (`baseEnv`)
 *   2. `settings.harnessFlags` entries
 *   3. Selected `OMK_HARNESS_PROFILE` preset (`apex` | `balanced` | `minimal` | `off`)
 *
 * When neither `OMK_HARNESS_PROFILE` nor `settings.harnessFlags` is set, returns
 * `baseEnv` unchanged by reference (G0 flag-off parity).
 */

export const HARNESS_PROFILE_ENV = "OMK_HARNESS_PROFILE";
export type HarnessProfileName = "off" | "minimal" | "balanced" | "apex";

export type HarnessFlagsSettings = Readonly<Record<string, boolean | string | undefined>>;

export const HARNESS_PROFILE_PRESETS: Readonly<Record<HarnessProfileName, Readonly<Record<string, string>>>> = {
	off: {},
	minimal: {
		OMK_MICROCOMPACT_SUPERSEDED_READS: "1",
		OMK_COMPACT_LOW_EFFORT: "1",
		OMK_EDIT_FUZZY_MATCH: "1",
	},
	balanced: {
		OMK_EFFORT_ENGINE: "v2",
		OMK_COMPACT_LOW_EFFORT: "1",
		OMK_TOKEN_ECONOMY: "1",
		OMK_CACHE_COST_GATE: "1",
		OMK_TRAJECTORY_DIET: "1",
		OMK_MICROCOMPACT_SUPERSEDED_READS: "1",
		OMK_COMPACT_MASK_STALE_TOOL_OUTPUT: "1",
		OMK_OVERFLOW_EMERGENCY_SHED: "1",
		OMK_EDIT_FUZZY_MATCH: "1",
		OMK_EDIT_THRASH_GUARD: "1",
		OMK_FILE_CHECKPOINTS: "1",
		OMK_SUBAGENT_MEMORY_GUARD: "1",
		OMK_LEAK_DETECTOR: "1",
	},
	apex: {
		OMK_EFFORT_ENGINE: "v2",
		OMK_COMPACT_LOW_EFFORT: "1",
		OMK_TOKEN_ECONOMY: "1",
		OMK_CACHE_COST_GATE: "1",
		OMK_GOAL_AWARE_SKIMMER: "1",
		OMK_TRAJECTORY_DIET: "1",
		OMK_EPISODE_FOLDING: "1",
		OMK_MICROCOMPACT_SUPERSEDED_READS: "1",
		OMK_COMPACT_MASK_STALE_TOOL_OUTPUT: "1",
		OMK_OVERFLOW_EMERGENCY_SHED: "1",
		OMK_COMPACT_STATE_SECTIONS: "1",
		OMK_COMPACT_KEEP_USER_MESSAGES: "1",
		OMK_FRONTIER_HARNESS: "1",
		OMK_EDIT_FUZZY_MATCH: "1",
		OMK_EDIT_THRASH_GUARD: "1",
		OMK_FILE_CHECKPOINTS: "1",
		OMK_TOOL_SEARCH: "1",
		OMK_GOAL_RESUME_PREFLIGHT: "1",
		OMK_SUBAGENT_MEMORY_GUARD: "1",
		OMK_LEAK_DETECTOR: "1",
	},
};

const HARNESS_FLAG_ENV_MAP: Readonly<Record<string, string>> = {
	harnessProfile: HARNESS_PROFILE_ENV,
	effortEngineV2: "OMK_EFFORT_ENGINE",
	effortEngine: "OMK_EFFORT_ENGINE",
	compactLowEffort: "OMK_COMPACT_LOW_EFFORT",
	tokenEconomy: "OMK_TOKEN_ECONOMY",
	cacheCostGate: "OMK_CACHE_COST_GATE",
	goalAwareSkimmer: "OMK_GOAL_AWARE_SKIMMER",
	trajectoryDiet: "OMK_TRAJECTORY_DIET",
	episodeFolding: "OMK_EPISODE_FOLDING",
	nativeSubagents: "OMK_NATIVE_SUBAGENTS",
	subagentMemoryGuard: "OMK_SUBAGENT_MEMORY_GUARD",
	leakDetector: "OMK_LEAK_DETECTOR",
	editFuzzyMatch: "OMK_EDIT_FUZZY_MATCH",
	writeStaleGuard: "OMK_WRITE_STALE_GUARD",
	editThrashGuard: "OMK_EDIT_THRASH_GUARD",
	compactMaskStaleToolOutput: "OMK_COMPACT_MASK_STALE_TOOL_OUTPUT",
	microcompactSupersededReads: "OMK_MICROCOMPACT_SUPERSEDED_READS",
	compactStateSections: "OMK_COMPACT_STATE_SECTIONS",
	compactKeepUserMessages: "OMK_COMPACT_KEEP_USER_MESSAGES",
	overflowEmergencyShed: "OMK_OVERFLOW_EMERGENCY_SHED",
	fileCheckpoints: "OMK_FILE_CHECKPOINTS",
	toolSearch: "OMK_TOOL_SEARCH",
	bashSandboxProtectPaths: "OMK_BASH_SANDBOX_PROTECT_PATHS",
	bashReadonlyClaims: "OMK_BASH_READONLY_CLAIMS",
	frontierHarness: "OMK_FRONTIER_HARNESS",
	goalResumePreflight: "OMK_GOAL_RESUME_PREFLIGHT",
	responseReasoningCap: "OMK_RESPONSE_REASONING_CAP",
	skillSearch: "OMK_SKILL_SEARCH",
};

function parseProfileName(raw: unknown): HarnessProfileName | undefined {
	if (typeof raw !== "string") return undefined;
	const norm = raw.trim().toLowerCase();
	if (norm === "off" || norm === "minimal" || norm === "balanced" || norm === "apex") return norm;
	return undefined;
}

function normalizeFlagValue(camelKey: string, value: boolean | string): string | undefined {
	if (camelKey === "effortEngineV2") {
		return typeof value === "boolean" ? (value ? "v2" : "v1") : value.trim().toLowerCase();
	}
	if (typeof value === "boolean") return value ? "1" : "0";
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function hasExplicitEnv(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
	const value = env[key];
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve effective env map combining `OMK_HARNESS_PROFILE`, `settings.harnessFlags`,
 * and explicit `baseEnv` (highest precedence). Returns `baseEnv` directly when idle.
 */
export function resolveEffectiveHarnessEnv(
	settings?: { readonly harnessFlags?: HarnessFlagsSettings },
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const flags = settings?.harnessFlags;
	const flagProfile = flags ? parseProfileName(flags.harnessProfile) : undefined;
	const envProfile = parseProfileName(baseEnv[HARNESS_PROFILE_ENV]);
	const profile = envProfile ?? flagProfile;
	const hasFlags = Boolean(flags && Object.keys(flags).length > 0);
	if (!profile && !hasFlags) return baseEnv;

	const resolved: NodeJS.ProcessEnv = { ...baseEnv };
	if (profile && profile !== "off") {
		resolved[HARNESS_PROFILE_ENV] = profile;
		for (const [envKey, presetVal] of Object.entries(HARNESS_PROFILE_PRESETS[profile])) {
			if (!hasExplicitEnv(baseEnv, envKey)) {
				resolved[envKey] = presetVal;
			}
		}
	}

	if (flags) {
		for (const [camelKey, rawValue] of Object.entries(flags)) {
			if (rawValue === undefined || camelKey === "harnessProfile") continue;
			if (!Object.hasOwn(HARNESS_FLAG_ENV_MAP, camelKey)) continue;
			const envKey = HARNESS_FLAG_ENV_MAP[camelKey];
			if (!envKey || hasExplicitEnv(baseEnv, envKey)) continue;
			const mapped = normalizeFlagValue(camelKey, rawValue);
			if (mapped !== undefined) resolved[envKey] = mapped;
		}
	}
	return resolved;
}

/**
 * Apply global `harnessFlags` and `OMK_HARNESS_PROFILE` preset values to unset slots
 * of `targetEnv`. Explicit environment variables always win; `settings.harnessFlags`
 * overrides preset values; unset/off leaves `targetEnv` untouched.
 */
export function applyGlobalApexHarnessFlagsToEnv(
	raw: unknown,
	targetEnv: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	const flags = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as HarnessFlagsSettings) : undefined;
	const flagProfile = flags ? parseProfileName(flags.harnessProfile) : undefined;
	const envProfile = parseProfileName(targetEnv[HARNESS_PROFILE_ENV]);
	const profile = envProfile ?? flagProfile;
	if (!profile && !flags) return [];

	const explicitBefore = new Set<string>();
	for (const key of Object.keys(targetEnv)) {
		if (hasExplicitEnv(targetEnv, key)) explicitBefore.add(key);
	}

	const applied: string[] = [];
	if (profile && profile !== "off") {
		if (!explicitBefore.has(HARNESS_PROFILE_ENV)) {
			targetEnv[HARNESS_PROFILE_ENV] = profile;
			applied.push(HARNESS_PROFILE_ENV);
		}
		for (const [envKey, presetVal] of Object.entries(HARNESS_PROFILE_PRESETS[profile])) {
			if (!explicitBefore.has(envKey)) {
				targetEnv[envKey] = presetVal;
				applied.push(envKey);
			}
		}
	}
	if (flags) {
		for (const [camelKey, rawValue] of Object.entries(flags)) {
			if (rawValue === undefined || camelKey === "harnessProfile") continue;
			if (!Object.hasOwn(HARNESS_FLAG_ENV_MAP, camelKey)) continue;
			const envKey = HARNESS_FLAG_ENV_MAP[camelKey];
			if (!envKey || explicitBefore.has(envKey)) continue;
			const mapped = normalizeFlagValue(camelKey, rawValue);
			if (mapped !== undefined) {
				targetEnv[envKey] = mapped;
				if (!applied.includes(envKey)) applied.push(envKey);
			}
		}
	}
	return applied;
}

export interface ActiveHarnessProfileSummary {
	readonly profile: HarnessProfileName;
	readonly activeFlags: readonly string[];
}

const INSPECTED_ENV_KEYS: readonly string[] = [
	...new Set(Object.values(HARNESS_FLAG_ENV_MAP).filter((key) => key !== HARNESS_PROFILE_ENV)),
];

export function describeActiveHarnessProfile(
	env: Readonly<Record<string, string | undefined>> = process.env,
): ActiveHarnessProfileSummary {
	const profile = parseProfileName(env[HARNESS_PROFILE_ENV]) ?? "off";
	const activeFlags = INSPECTED_ENV_KEYS.filter((key) => {
		const raw = env[key]?.trim().toLowerCase();
		return Boolean(raw && raw !== "0" && raw !== "false" && raw !== "off");
	});
	return { profile, activeFlags };
}

export function resolveHarnessEnvFromSettings(
	settingsManager: { getGlobalSettings(): unknown },
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return resolveEffectiveHarnessEnv(
		settingsManager.getGlobalSettings() as { readonly harnessFlags?: HarnessFlagsSettings },
		baseEnv,
	);
}
