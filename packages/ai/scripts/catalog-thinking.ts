import type { Api, Model, ModelThinkingLevel } from "../src/types.ts";

type ThinkingMap = NonNullable<Model<Api>["thinkingLevelMap"]>;
const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** OpenRouter's own per-route vocabulary wins over model-family guesses. */
export function openRouterThinkingMap(value: unknown): ThinkingMap | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid OpenRouter reasoning metadata");
	const mandatory = "mandatory" in value ? value.mandatory : undefined;
	if (mandatory !== undefined && typeof mandatory !== "boolean")
		throw new TypeError("Invalid reasoning mandatory flag");
	const efforts = "supported_efforts" in value ? value.supported_efforts : undefined;
	if (efforts === undefined) return mandatory === true ? { off: null } : undefined;
	if (!Array.isArray(efforts) || efforts.length === 0 || !efforts.every((effort) => typeof effort === "string")) {
		throw new TypeError("Invalid OpenRouter supported efforts");
	}
	const result: ThinkingMap = {};
	for (const level of LEVELS) {
		const wireValue = level === "off" ? "none" : level;
		result[level] = efforts.includes(wireValue) && !(level === "off" && mandatory) ? wireValue : null;
	}
	if (mandatory === false) result.off = "none";
	if (!Object.values(result).some((level) => typeof level === "string")) {
		throw new TypeError("No supported OpenRouter effort can be represented");
	}
	return result;
}

const GPT6_ASTRA_ID = /(?:^|\/)gpt-6-astra(?:-pro)?(?::batch)?$/;
const GPT6_SOL_ID = /(?:^|\/)gpt-6-sol(?:-pro)?(?::batch)?$/;
// GPT-6 Sol/Luna outside OpenRouter: models.dev declares effort none~max for
// `openai`, `azure`, and `opencode` Responses routes (checked 2026-09-23).
const GPT6_SOL_LUNA_ID = /^gpt-6-(?:sol|luna)(?:-pro)?$/;
const OPUS_55_PLUS_ID = /(?:^|[./])claude-opus-5-[56](?:[^\d]|$)|(?:^|[./])claude-opus-5\.[56](?:[^\d]|$)/;
const SONNET_56_ID = /(?:^|[./])claude-sonnet-5-6(?:[^\d]|$)|(?:^|[./])claude-sonnet-5\.6(?:[^\d]|$)/;
const GPT6_ASTRA_APIS = ["openai-responses", "azure-openai-responses", "openai-completions"] as const;

/** OMK `ultra` is a selector alias for Astra's documented ceiling, `max`. */
export function applyGpt6AstraUltraAlias(model: Model<Api>): void {
	if (!model.reasoning) return;
	if (!GPT6_ASTRA_ID.test(model.id)) return;
	if (!(GPT6_ASTRA_APIS as readonly string[]).includes(model.api)) return;
	model.thinkingLevelMap = { ...model.thinkingLevelMap, ultra: "max" };
}

// GPT-6.1 Sol drops `none` and `minimal` (https://developers.openai.com/api/docs/models/gpt-6.1-sol);
// models.dev declares low~max on the openai, azure, opencode, and github-copilot Responses routes
// (checked 2026-09-30). OpenRouter carries its own mandatory declaration.
const GPT61_SOL_ID = /^gpt-6\.1-sol(?:-pro)?$/;
const GPT61_TERRA_ID = /^gpt-6\.1-terra$/;
// Vercel fronts V4.1 Flash and its dated snapshots (the `-1017` rollout was published
// 2026-10-17) with anthropic-messages; the Messages effort ladder matches the same
// none/low/high/max contract the base route carries.
const VERCEL_DEEPSEEK_V41_FLASH_ID = /^deepseek\/deepseek-v4\.1-flash(?:-\d{4})?$/;

/** New documented families not covered by the legacy generator's version checks. */
export function applyCurrentThinkingMetadata(model: Model<Api>): void {
	if (!model.reasoning) return;
	if (
		(model.provider === "mistral" || model.provider === "opencode") &&
		(model.id === "mistral-large-4" || model.id === "mistral-large-4-0") &&
		(model.api === "mistral-conversations" || model.api === "openai-completions")
	) {
		// Mistral's preview exposes only none/high; Zen forwards the same Chat Completions contract.
		model.thinkingLevelMap = { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null, ultra: null };
	}
	if (model.provider === "vercel-ai-gateway" && VERCEL_DEEPSEEK_V41_FLASH_ID.test(model.id) && model.api === "anthropic-messages") {
		model.thinkingLevelMap = { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" };
		// Messages effort is separate from a token budget; do not collapse max through clampReasoning().
		model.compat = { ...model.compat, forceAdaptiveThinking: true };
	}
	// OpenCode Zen and Go front the same chat/completions gateway for V4.1 Flash
	// (https://opencode.ai/docs/zen/, https://opencode.ai/docs/go/), so both carry the native contract.
	if (
		((model.provider === "deepseek" && model.id === "deepseek-flash") ||
			(model.provider === "opencode" && model.id === "deepseek-v4.1-flash") ||
			(model.provider === "opencode-go" && (model.id === "deepseek-flash" || model.id === "deepseek-v4.1-flash"))) &&
		model.api === "openai-completions"
	) {
		model.thinkingLevelMap = { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" };
		model.compat = {
			...model.compat, thinkingFormat: "deepseek", supportsReasoningEffort: true,
			requiresReasoningContentOnAssistantMessages: true, maxTokensField: "max_tokens",
		};
	}
	if (model.provider === "deepseek" && model.id.startsWith("deepseek-v4-")) {
		model.thinkingLevelMap = { ...model.thinkingLevelMap, low: "low", max: "max" };
	}
	if (GPT6_ASTRA_ID.test(model.id) && (GPT6_ASTRA_APIS as readonly string[]).includes(model.api)) {
		model.thinkingLevelMap = {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
			ultra: "max",
		};
	}
	if (
		model.provider === "openrouter" &&
		GPT6_SOL_ID.test(model.id) &&
		(GPT6_ASTRA_APIS as readonly string[]).includes(model.api)
	) {
		// OpenRouter declares none through max. Vercel's live route stops at high,
		// so this ladder stays route-scoped.
		model.thinkingLevelMap = {
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
	}
	if (
		model.provider !== "openrouter" &&
		GPT6_SOL_LUNA_ID.test(model.id) &&
		(model.api === "openai-responses" || model.api === "azure-openai-responses")
	) {
		// models.dev declares none/low/medium/high/xhigh/max on the openai, azure,
		// and opencode Responses routes for GPT-6 Sol and Luna (2026-09-23). Vercel
		// fronts them with anthropic-messages (budget path) and openai-codex has its
		// own xhigh ceiling, so both stay out of this rule.
		model.thinkingLevelMap = {
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
	}
	if (
		model.provider !== "openrouter" &&
		GPT61_SOL_ID.test(model.id) &&
		(model.api === "openai-responses" || model.api === "azure-openai-responses")
	) {
		// Unlike GPT-6 Sol there is no `none`: thinking stays on. The Codex route carries its
		// own ladder, including `ultra`, in generate-models.ts.
		model.thinkingLevelMap = {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
	}
	if (
		model.provider === "openai" && GPT61_TERRA_ID.test(model.id) && model.api === "openai-responses" ||
		model.provider === "azure-openai-responses" && GPT61_TERRA_ID.test(model.id) && model.api === "azure-openai-responses"
	) {
		// https://developers.openai.com/api/docs/models/gpt-6.1-terra
		model.thinkingLevelMap = {
			off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultra: null,
		};
	}
	if (/(?:^|[/.])claude-opus-5(?:[.@:-]|$)/.test(model.id) && !OPUS_55_PLUS_ID.test(model.id)) {
		model.thinkingLevelMap = {
			off: undefined,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
		if (model.api === "anthropic-messages") model.compat = { ...model.compat, forceAdaptiveThinking: true };
	}
	if (OPUS_55_PLUS_ID.test(model.id) || SONNET_56_ID.test(model.id)) {
		// Opus 5.5+ and Sonnet 5.6 adaptive thinking cannot be disabled; temperature is rejected.
		model.thinkingLevelMap = {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
		if (model.api === "anthropic-messages")
			model.compat = {
				...model.compat,
				forceAdaptiveThinking: true,
				supportsDisabledThinking: false,
				supportsTemperature: false,
			};
	}
	if (model.id.toLowerCase().includes("fable")) {
		// https://platform.claude.com/docs/en/models/fable-5-2/overview
		// Fable always thinks adaptively and exposes low through max, never off or a token budget.
		model.thinkingLevelMap = {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
			ultra: model.thinkingLevelMap?.ultra,
		};
		if (model.api === "anthropic-messages") {
			model.compat = {
				...model.compat,
				forceAdaptiveThinking: true,
				supportsDisabledThinking: false,
				supportsTemperature: false,
			};
		}
	}
	// gemini-4-argon (2026-10-13) keeps the 3.7/3.8 Flash contract: Google's thinking doc
	// lists it On (medium) with low/medium/high only, so there is no real off level.
	// https://ai.google.dev/gemini-api/docs/thinking (checked 2026-10-14)
	if (
		(model.api === "google-generative-ai" || model.api === "google-vertex") &&
		/^(?:gemini-3\.[78]-flash|gemini-4-argon)(?:-|$)/.test(model.id)
	) {
		model.thinkingLevelMap = { off: null, minimal: null, low: "LOW", medium: "MEDIUM", high: "HIGH" };
	}
}
