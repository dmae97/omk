import { MODELS } from "./models.generated.ts";
import { supportsAdaptiveThinking } from "./providers/bedrock-thinking.ts";
import { applyGrokThinking } from "./providers/grok-thinking.ts";
import type { Api, KnownProvider, Model, ModelPricingStatus, ModelThinkingLevel, Usage, UsageCost } from "./types.ts";
import { nonNegativeTokenCount } from "./usage-share.ts";

const modelRegistry: Map<string, Map<string, Model<Api>>> = new Map();

function isConfirmedFreeModel<TApi extends Api>(model: Model<TApi>): boolean {
	const id = model.id.toLowerCase();
	if (id.endsWith(":free") || id.endsWith("-free")) return true;
	return false;
}

/**
 * Classify a model's catalog pricing certainty without treating unconfirmed zero-cost
 * placeholders (such as unreleased models or subscription-only routes) as free ($0).
 */
export function getModelPricingStatus<TApi extends Api>(model: Model<TApi>): ModelPricingStatus {
	if (model.pricingStatus === "known" || model.pricingStatus === "free" || model.pricingStatus === "unknown") {
		return model.pricingStatus;
	}
	const { input, output, cacheRead, cacheWrite } = model.cost;
	if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) return "known";
	if (isConfirmedFreeModel(model)) return "free";
	return "unknown";
}

/**
 * Whether this model has confirmed pricing (`"known"` or `"free"`) suitable for
 * cost-based routing or benchmark cost comparisons.
 */
export function isCostComparableForRouting<TApi extends Api>(model: Model<TApi>): boolean {
	return getModelPricingStatus(model) !== "unknown";
}

/**
 * Return comparable USD cost for routing/evaluation, or `undefined` when pricing is `"unknown"`.
 * Unknown-priced usage must never compare as cheaper than confirmed paid models.
 */
export function resolveComparableCostUsd(cost: UsageCost): number | undefined {
	if (cost.pricingStatus === "unknown") return undefined;
	return cost.total;
}

// Initialize registry from MODELS on module load
for (const [provider, models] of Object.entries(MODELS)) {
	const providerModels = new Map<string, Model<Api>>();
	for (const [id, model] of Object.entries(models)) {
		const generated = model as Model<Api>;
		const withWindow =
			provider !== "opencode-go" && generated.id.toLowerCase().includes("gpt-5.6")
				? { ...generated, contextWindow: 1_000_000 }
				: generated;
		providerModels.set(id, provider === "xai" ? applyGrokThinking(withWindow) : withWindow);
	}
	modelRegistry.set(provider, providerModels);
}

type ModelApi<
	TProvider extends KnownProvider,
	TModelId extends keyof (typeof MODELS)[TProvider],
> = (typeof MODELS)[TProvider][TModelId] extends { api: infer TApi } ? (TApi extends Api ? TApi : never) : never;

export function getModel<TProvider extends KnownProvider, TModelId extends keyof (typeof MODELS)[TProvider]>(
	provider: TProvider,
	modelId: TModelId,
): Model<ModelApi<TProvider, TModelId>> {
	const providerModels = modelRegistry.get(provider);
	return providerModels?.get(modelId as string) as Model<ModelApi<TProvider, TModelId>>;
}

export function getProviders(): KnownProvider[] {
	return Array.from(modelRegistry.keys()) as KnownProvider[];
}

export function getModels<TProvider extends KnownProvider>(
	provider: TProvider,
): Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[] {
	const models = modelRegistry.get(provider);
	return models ? (Array.from(models.values()) as Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[]) : [];
}

export function calculateCost<TApi extends Api>(model: Model<TApi>, usage: Usage): Usage["cost"] {
	const pricingStatus = getModelPricingStatus(model);
	usage.cost.pricingStatus = pricingStatus;
	if (pricingStatus === "unknown" || pricingStatus === "free") {
		usage.cost.input = 0;
		usage.cost.output = 0;
		usage.cost.cacheRead = 0;
		usage.cost.cacheWrite = 0;
		usage.cost.total = 0;
		return usage.cost;
	}
	// Anthropic charges 2x base input for 1h cache writes; clamp 1h subset to total cacheWrite.
	const inputTokens = nonNegativeTokenCount(usage.input);
	const outputTokens = nonNegativeTokenCount(usage.output);
	const cacheReadTokens = nonNegativeTokenCount(usage.cacheRead);
	const cacheWriteTokens = nonNegativeTokenCount(usage.cacheWrite);
	const longWrite = Math.min(cacheWriteTokens, nonNegativeTokenCount(usage.cacheWrite1h));
	const shortWrite = cacheWriteTokens - longWrite;
	usage.cost.input = (model.cost.input / 1000000) * inputTokens;
	usage.cost.output = (model.cost.output / 1000000) * outputTokens;
	usage.cost.cacheRead = (model.cost.cacheRead / 1000000) * cacheReadTokens;
	usage.cost.cacheWrite = (model.cost.cacheWrite * shortWrite + model.cost.input * 2 * longWrite) / 1000000;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	return usage.cost;
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
];

/**
 * Whether this model's reasoning transport silently collapses every top-tier
 * level (xhigh/max/ultra) onto the "high" wire value. When true, offering
 * those levels would show a label that changes nothing — they must be hidden.
 *
 * Only apis whose own adapters perform the collapse are listed; effort-
 * forwarding apis pass the mapped value verbatim, so the level is real there.
 */
function collapsesTopTierThinkingLevels<TApi extends Api>(model: Model<TApi>): boolean {
	if (model.api === "anthropic-messages") {
		const compat = model.compat as { forceAdaptiveThinking?: boolean } | undefined;
		return compat?.forceAdaptiveThinking !== true;
	}
	if (model.api === "bedrock-converse-stream") {
		const id = model.id.toLowerCase();
		const name = model.name?.toLowerCase() ?? "";
		const isClaude =
			id.includes("anthropic.claude") ||
			id.includes("anthropic/claude") ||
			name.includes("anthropic.claude") ||
			name.includes("anthropic/claude") ||
			name.includes("claude");
		return isClaude && !supportsAdaptiveThinking(model.id, model.name);
	}
	return model.api === "google-generative-ai" || model.api === "google-vertex";
}

export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	const collapsesTopTier = collapsesTopTierThinkingLevels(model);

	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		// xhigh, max, and ultra are top-tier levels only exposed when a model explicitly maps them.
		if (level === "xhigh" || level === "max" || level === "ultra") {
			// Hide levels whose wire payload is identical to "high" (budget-path
			// collapse) — the picker must not promise effort that never ships.
			if (collapsesTopTier) return false;
			return mapped !== undefined;
		}
		return true;
	});
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual<TApi extends Api>(
	a: Model<TApi> | null | undefined,
	b: Model<TApi> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}
