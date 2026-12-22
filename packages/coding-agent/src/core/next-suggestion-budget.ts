/**
 * Spec 103 §2.1/§2.4: independent caps for the next-task suggestion request.
 *
 * Everything here is used only with `OMK_NEXT_SUGGESTIONS_CAPS` on (default
 * off). With the flag off the suggestion request and its skip decisions are
 * byte-identical to the spec 091 "reuse" arm. Defaults are fixed in the spec and
 * overridden by env; an explicit 0 cap skips the suggestion (`budget_unset`).
 */
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions, ThinkingLevel } from "omk-ai";
import { promptCacheCapability } from "omk-ai";

export const NEXT_SUGGESTIONS_CAPS_ENV = "OMK_NEXT_SUGGESTIONS_CAPS";
export const SUGGESTION_DEADLINE_ENV = "OMK_NEXT_SUGGESTIONS_DEADLINE_MS";
export const SUGGESTION_MAX_COST_ENV = "OMK_NEXT_SUGGESTIONS_MAX_COST_USD";
export const SUGGESTION_MAX_REASONING_ENV = "OMK_NEXT_SUGGESTIONS_MAX_REASONING";

export interface SuggestionBudget {
	readonly maxReasoning: ThinkingLevel | "inherit";
	readonly deadlineMs: number;
	readonly maxCostUsd: number;
}

const LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function isSuggestionCapsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return /^(?:1|on|true|yes)$/i.test(env[NEXT_SUGGESTIONS_CAPS_ENV]?.trim() ?? "");
}

/**
 * Spec 103 §2.1 defaults (Tech Lead ruling 2026-10-21). Env only overrides.
 * - deadline 30 s: `DEFAULT_TIMEOUT_MS` of the other background side-call, advisory-judge-model.ts.
 * - max cost $0.02: automation default run budget `maxCostUsd: 10` over `maxToolCalls: 500`
 *   (automation/index.ts), i.e. the per-action share of the default run budget.
 * - max reasoning `inherit`: today's bytes (arm B, §5); a lower level is an arm, never forced.
 */
export const DEFAULT_SUGGESTION_BUDGET: SuggestionBudget = Object.freeze({
	maxReasoning: "inherit",
	deadlineMs: 30_000,
	maxCostUsd: 0.02,
});

type Override = number | "zero" | undefined;

/** A positive number overrides; an explicit 0 disables; anything else keeps the default. */
function override(raw: string | undefined): Override {
	if (raw === undefined || raw.trim() === "") return undefined;
	const value = Number(raw);
	if (value === 0) return "zero";
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Defaults plus env overrides; `undefined` (skip `budget_unset`) only when a cap is explicitly set to 0. */
export function suggestionBudgetFromEnv(env: NodeJS.ProcessEnv = process.env): SuggestionBudget | undefined {
	const deadline = override(env[SUGGESTION_DEADLINE_ENV]);
	const cost = override(env[SUGGESTION_MAX_COST_ENV]);
	if (deadline === "zero" || cost === "zero") return undefined;
	const rawLevel = env[SUGGESTION_MAX_REASONING_ENV]?.trim();
	const level = LEVELS.find((candidate) => candidate === rawLevel);
	return {
		maxReasoning: level ?? DEFAULT_SUGGESTION_BUDGET.maxReasoning,
		deadlineMs: deadline === undefined ? DEFAULT_SUGGESTION_BUDGET.deadlineMs : Math.floor(deadline),
		maxCostUsd: cost ?? DEFAULT_SUGGESTION_BUDGET.maxCostUsd,
	};
}

/** `inherit` keeps the recorded options object; a lower cap only lowers reasoning, never raises it. */
export function cappedSuggestionOptions(
	options: SimpleStreamOptions | undefined,
	budget: SuggestionBudget,
): SimpleStreamOptions | undefined {
	const current = options?.reasoning;
	if (budget.maxReasoning === "inherit" || !current) return options;
	if (LEVELS.indexOf(current) <= LEVELS.indexOf(budget.maxReasoning)) return options;
	return { ...options, reasoning: budget.maxReasoning };
}

/** Rough prompt-side token count: serialized context length / 3 (leans high on purpose). */
export function estimateContextInputTokens(context: Context): number {
	return Math.ceil(JSON.stringify(context).length / 3);
}

/**
 * Pre-flight estimate in USD: every input token at the highest of the model's
 * input / cache-read / cache-write rates, plus the full output cap. Tokens of
 * `cachedPrefix`, passed only when the cache check finds it warm, are priced at
 * the cache-read rate, so a provider cache miss can cost more than this. Rates
 * are per million tokens.
 */
export function estimateSuggestionCostUsd(
	model: Model<Api>,
	context: Context,
	maxOutputTokens: number,
	cachedPrefix?: Context,
): number {
	const cost = model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const inputRate = Math.max(cost.input ?? 0, cost.cacheRead ?? 0, cost.cacheWrite ?? 0);
	const readRate = cost.cacheRead > 0 ? cost.cacheRead : inputRate;
	const inputTokens = estimateContextInputTokens(context);
	const cachedTokens = cachedPrefix ? Math.min(estimateContextInputTokens(cachedPrefix), inputTokens) : 0;
	const inputCost = cachedTokens * readRate + (inputTokens - cachedTokens) * inputRate;
	return (inputCost + maxOutputTokens * (cost.output ?? 0)) / 1_000_000;
}

// Subscription and local-proxy endpoints may report zero prices even on a measured cache hit.
const OBSERVED_ZERO_PRICE_CACHE_ENDPOINTS: ReadonlyArray<{ readonly provider: string; readonly api: string }> = [
	{ provider: "openai-codex", api: "openai-codex-responses" },
	{ provider: "antigravity", api: "anthropic-messages" },
	{ provider: "google-proxy", api: "anthropic-messages" },
	{ provider: "kimi-coding", api: "anthropic-messages" },
	{ provider: "workbuddy", api: "openai-completions" },
	{ provider: "modelstudio-maas", api: "openai-completions" },
	{ provider: "zai", api: "openai-completions" },
	{ provider: "codex-chatgpt-web", api: "openai-responses" },
];

export function hasObservedCodexHit(
	model: Model<Api>,
	final: AssistantMessage,
	options?: SimpleStreamOptions,
): boolean {
	const allowed = OBSERVED_ZERO_PRICE_CACHE_ENDPOINTS.some(
		(entry) => entry.provider === model.provider && entry.api === model.api,
	);
	const modelMatches = final.model === model.id || final.model.startsWith(`${model.id}-`);
	return (
		allowed &&
		final.api === model.api &&
		final.provider === model.provider &&
		modelMatches &&
		options?.cacheRetention !== "none" &&
		Number.isSafeInteger(final.usage?.cacheRead) &&
		final.usage.cacheRead > 0
	);
}

/** Pick active model's quota window when present; otherwise highest usedPercent across windows. */
export function quotaPercentFromSnapshot(
	windows: ReadonlyArray<{ readonly label?: string; readonly usedPercent?: number }>,
	activeModelId?: string,
): number | undefined {
	const matched = activeModelId
		? windows.filter((w) => w.label === activeModelId || Boolean(w.label?.startsWith(`${activeModelId}-`)))
		: [];
	const used = (matched.length > 0 ? matched : windows)
		.map((w) => w.usedPercent)
		.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	return used.length > 0 ? Math.max(...used) : undefined;
}
export type CacheCheck = "ok" | "no_cache_support" | "cache_capability_unknown" | "cache_cold";

/** Table-based replacement for `supportsPromptCache` + `cacheTtlMs`; record start time is the anchor. */
export function checkSuggestionCache(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	elapsedMs: number,
): CacheCheck {
	const capability = promptCacheCapability(model, options?.cacheRetention);
	if (capability.kind === "none") return "no_cache_support";
	if (capability.kind === "unknown") return "cache_capability_unknown";
	return elapsedMs >= capability.coldAfterMs ? "cache_cold" : "ok";
}
