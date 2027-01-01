const OPT_IN_HARNESS_FLAGS: readonly string[] = [
	"OMK_AUTO_ESCALATION",
	"OMK_BASH_READONLY_CLAIMS",
	"OMK_BASH_SANDBOX_PROTECT_PATHS",
	"OMK_CACHE_COST_GATE",
	"OMK_COMPACT_KEEP_USER_MESSAGES",
	"OMK_COMPACT_LOW_EFFORT",
	"OMK_COMPACT_MASK_STALE_TOOL_OUTPUT",
	"OMK_COMPACT_STATE_SECTIONS",
	"OMK_CONTEXT_FOLDING",
	"OMK_CONTEXT_GOVERNOR",
	"OMK_CORE4_LAZY_SCHEMA",
	"OMK_COUPLING_GATE",
	"OMK_CROSS_PROVIDER_HANDOFF",
	"OMK_DELIVERABLE_GUARD",
	"OMK_EDIT_FUZZY_MATCH",
	"OMK_EDIT_OSCILLATION_GUARD",
	"OMK_EFFORT_ENGINE",
	"OMK_EPISODE_FOLDING",
	"OMK_FILE_CHECKPOINTS",
	"OMK_FINISH_CHECK_EXTRA_TURN",
	"OMK_FINISH_CHECK_REVERIFY",
	"OMK_FRONTIER_HARNESS",
	"OMK_GOAL_AST_AUDIT",
	"OMK_GOAL_AWARE_SKIMMER",
	"OMK_GOAL_CRITIC",
	"OMK_GOAL_RESUME_PREFLIGHT",
	"OMK_GOAL_VERIFY_TWO_STAGE",
	"OMK_HARNESS_PROFILE",
	"OMK_HARNESS_V32",
	"OMK_HASHLINE_EDIT",
	"OMK_L1_AFTER_EDIT",
	"OMK_LEAK_DETECTOR",
	"OMK_NATIVE_SUBAGENTS",
	"OMK_OVERFLOW_EMERGENCY_SHED",
	"OMK_PARETO_HARNESS",
	"OMK_PROGRESS_DIAGRAM",
	"OMK_READ_DEDUP",
	"OMK_REPO_MAP",
	"OMK_SKILL_SEARCH",
	"OMK_SKILL_SELECT",
	"OMK_SUBAGENT_ADAPTORCH",
	"OMK_SUBAGENT_MEMORY_GUARD",
	"OMK_TIERED_COMPACTION",
	"OMK_TODO_VERIFY",
	"OMK_TOKEN_ECONOMY",
	"OMK_TOOL_CIRCUIT_BREAKER",
	"OMK_TOOL_MORPHING",
	"OMK_TOOL_RESULT_BUDGET",
	"OMK_TOOL_SEARCH",
	"OMK_TRAJECTORY_DIET",
	"OMK_WORKTREE_RACE",
	"OMK_WPL_TOOL_GUARD",
	"OMK_WRITE_STALE_GUARD",
];

const ENABLED_FLAG_VALUES = new Set([
	"1",
	"true",
	"on",
	"yes",
	"enable",
	"enabled",
	"shadow",
	"enforce",
	"always",
	"compact",
	"full",
	"bm25",
	"metacon",
]);

const KEY_SPECIFIC_ENABLED_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
	OMK_EFFORT_ENGINE: new Set(["v2"]),
	OMK_HARNESS_PROFILE: new Set(["minimal", "balanced", "apex"]),
	OMK_NATIVE_SUBAGENTS: new Set(["auto"]),
};

/**
 * Collect names (never values) of enabled opt-in/experimental OMK harness flags.
 * Returns `undefined` when none are enabled so flag-off turn metrics stay byte-identical.
 */
export function collectOptInHarnessFlags(env: NodeJS.ProcessEnv = process.env): readonly string[] | undefined {
	const active: string[] = [];
	for (const name of OPT_IN_HARNESS_FLAGS) {
		const raw = env[name]?.trim().toLowerCase();
		if (raw && (ENABLED_FLAG_VALUES.has(raw) || KEY_SPECIFIC_ENABLED_VALUES[name]?.has(raw))) active.push(name);
	}
	return active.length > 0 ? active : undefined;
}

export function attachOptInHarnessFlags<
	T extends { readonly purpose?: unknown; readonly activeHarnessFlags?: readonly string[] },
>(input: T): T {
	if (input.activeHarnessFlags !== undefined || input.purpose !== undefined) return input;
	const activeHarnessFlags = collectOptInHarnessFlags();
	return activeHarnessFlags ? { ...input, activeHarnessFlags } : input;
}

export function parseHarnessFlagsField(
	value: unknown,
	validateId: (item: unknown) => string,
): readonly string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > 64) throw new TypeError("Invalid metric harness flags");
	const flags = value.map((item) => validateId(item));
	return flags.length > 0 ? flags : undefined;
}

/** Spec 103b: closed skip-reason enum for caps-on skip records (mirrors `SuggestionSkipReason`). */
export const SUGGESTION_SKIP_REASONS = [
	"no_record",
	"not_completed",
	"error",
	"aborted",
	"model_changed",
	"no_cache_support",
	"cache_cold",
	"near_usage_limit",
	"usage_unavailable",
	"over_cost_cap",
	"cache_capability_unknown",
	"budget_unset",
] as const;
export type SuggestionMetricSkipReason = (typeof SUGGESTION_SKIP_REASONS)[number];
