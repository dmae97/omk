/**
 * Deterministic model-identity and tier resolver for OMK's 14 frontier model harnesses.
 *
 * Matches explicit native providers or canonical model leaf IDs (including gateway
 * namespaces such as OpenRouter, Bedrock, Vertex, Nvidia, Cursor, Devin, OpenCode-Go)
 * while failing closed on anonymous aliases and non-coding audio/media models.
 */
import { FRONTIER_HARNESS_PROFILES } from "./frontier-harness-profiles.ts";
import {
	FRONTIER_HARNESS_ENV,
	type FrontierEffortLevel,
	type FrontierFamilyId,
	type FrontierHarnessProfile,
	type FrontierIntent,
	type FrontierModelRef,
	type FrontierModelTier,
	type FrontierPruningPolicy,
} from "./frontier-harness-types.ts";

const ANONYMOUS_ALIASES = new Set(["auto", "default", "router", "best"]);

const EXCLUDED_LEAF_PATTERN =
	/^(?:gpt[-_.](?:3\.5|audio|realtime)|grok[-_.](?:voice|imagine)|gemini[-_.](?:nano-banana|1\.5)|voxtral)(?:$|[-_.:])/i;

const BEDROCK_REGION_PREFIX = /^(?:us-gov|us|eu|au|jp|in|apac|global)\./;
// Preserve Bedrock `deepseek.v3*` / `deepseek.r1*` while stripping redundant `deepseek.deepseek-*`.
const VENDOR_DOT_PREFIX =
	/^(?:anthropic|openai|xai|zai|qwen|moonshotai|moonshot|minimax|google|mistral|deepseek(?=\.deepseek))\./;
const WRAPPER_DASH_PREFIX = /^(?:cursor|zai)-/;
const DEVIN_PROXY_PREFIX = /^model_(?:google_|chat_)?/;

const NATIVE_PROVIDER_FAMILY: Readonly<Record<string, FrontierFamilyId>> = {
	anthropic: "claude",
	openai: "openai-codex",
	"openai-codex": "openai-codex",
	google: "gemini",
	"google-gemini-cli": "gemini",
	"google-antigravity": "gemini",
	deepseek: "deepseek",
	xai: "grok",
	devin: "devin",
	mistral: "mistral",
	moonshot: "kimi",
	"kimi-coding": "kimi",
	zai: "glm",
	zhipu: "glm",
	minimax: "minimax",
	"minimax-cn": "minimax",
	xiaomi: "mimo",
	bytedance: "seed",
	"bytedance-seed": "seed",
	stepfun: "stepfun",
};

/** Ordered leaf-ID matchers (specific prefixes like `deepseek-r1-distill-qwen` before `qwen`). */
const LEAF_MATCHERS: ReadonlyArray<{ readonly family: FrontierFamilyId; readonly pattern: RegExp }> = [
	{ family: "deepseek", pattern: /^deepseek[-_.](?:v\d|r\d|(?:chat|reasoner|flash|pro|coder)(?:$|[-_.:]))/i },
	{ family: "claude", pattern: /^claude[-_.](?:opus|sonnet|haiku|fable|3|4|5|6)/i },
	{
		family: "openai-codex",
		pattern:
			/^(?:gpt[-_.](?:4[._]1|4o|5|6|oss|astra|sol|luna|terra|chat|mini|latest)(?:$|[-_.:])|o[345](?:$|[-_.:])|codex(?:$|[-_.:]))/i,
	},
	{ family: "gemini", pattern: /^gemini[-_.](?:2|3|4|5|pro|flash|neon|argon|carbon|hydrogen)/i },
	{ family: "grok", pattern: /^grok[-_.](?:3|4|5|code|beta|build|latest)/i },
	{ family: "devin", pattern: /^swe[-_.]?[23](?:$|[-_.:])/i },
	{
		family: "mistral",
		pattern: /^(?:devstral|codestral|magistral|mistral[-_.](?:large|medium|small|next)|ministral)(?:$|[-_.:])/i,
	},
	{ family: "kimi", pattern: /^kimi[-_.](?:k\d|latest|thinking|fast|pro)/i },
	{ family: "glm", pattern: /^glm[-_.](?:4|5|6|latest|fast|flash)/i },
	{
		family: "qwen",
		pattern: /^(?:qwen[-_.]?(?:2\.5|3(?:p\d+)?|4)|qwen[-_.](?:plus|max|coder|next|vl)|qwq)(?:$|[-_.:])/i,
	},
	{ family: "minimax", pattern: /^minimax[-_.](?:m\d|text|01|latest)/i },
	{ family: "mimo", pattern: /^mimo[-_.](?:v\d|pro|flash|rl)/i },
	{ family: "seed", pattern: /^(?:seed[-_.]?[12]|doubao[-_.](?:seed|pro|lite|code|1\.5|1\.6|2))/i },
	{ family: "stepfun", pattern: /^step[-_.]?(?:2|3|4|5)(?:$|[-_.:])/i },
];

const CODING_TIER_PATTERN = /(?:^|[-_.])(?:codex|coder|code|devstral|codestral|swe[-_.]?[23])(?:$|[-_.])/i;
const REASONING_TIER_PATTERN = /(?:^|[-_.])(?:r1|thinking|reasoner|qwq|magistral|o[345])(?:$|[-_.])/i;
const FAST_TIER_PATTERN = /(?:^|[-_.])(?:flash|mini|lite|haiku|turbo|nano|air|highspeed|fast)(?:$|[-_.])/i;

export function isFrontierHarnessEnabled(
	env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return env[FRONTIER_HARNESS_ENV]?.trim() === "1";
}

export function normalizeFrontierLeafId(modelId: string): string {
	const raw = modelId
		.slice(modelId.lastIndexOf("/") + 1)
		.trim()
		.replace(/^~+/, "");
	// Strip OpenRouter-style tier suffixes like `:free`, `:batch`, `:thinking`, `:tee` for matching.
	const colon = raw.indexOf(":");
	const base = (colon === -1 ? raw : raw.slice(0, colon)).toLowerCase();
	return base
		.replace(BEDROCK_REGION_PREFIX, "")
		.replace(VENDOR_DOT_PREFIX, "")
		.replace(WRAPPER_DASH_PREFIX, "")
		.replace(DEVIN_PROXY_PREFIX, "");
}

export function isExcludedNonCodingLeaf(normalizedLeaf: string): boolean {
	return !normalizedLeaf || ANONYMOUS_ALIASES.has(normalizedLeaf) || EXCLUDED_LEAF_PATTERN.test(normalizedLeaf);
}

export function resolveFrontierFamily(model: FrontierModelRef | undefined): FrontierFamilyId | undefined {
	if (!model) return undefined;
	const leaf = normalizeFrontierLeafId(model.id);
	if (isExcludedNonCodingLeaf(leaf)) return undefined;

	// Leaf ID wins over provider so gateway routes (openrouter, bedrock, vertex, cursor, devin, mistral) pick the true family.
	for (const { family, pattern } of LEAF_MATCHERS) {
		if (pattern.test(leaf)) return family;
	}

	const provider = model.provider.trim().toLowerCase();
	return NATIVE_PROVIDER_FAMILY[provider];
}

export function resolveFrontierModelTier(model: FrontierModelRef | undefined): FrontierModelTier {
	if (!model) return "flagship";
	const leaf = normalizeFrontierLeafId(model.id);
	if (!leaf) return "flagship";
	if (CODING_TIER_PATTERN.test(leaf)) return "coding";
	if (REASONING_TIER_PATTERN.test(leaf)) return "reasoning";
	if (FAST_TIER_PATTERN.test(leaf)) return "fast";
	return "flagship";
}

export function resolveEffectiveFrontierPruning(
	profile: FrontierHarnessProfile,
	model: FrontierModelRef | undefined,
): FrontierPruningPolicy {
	const tier = resolveFrontierModelTier(model);
	if (tier === "coding") {
		return { ...profile.pruning, keepRecentToolResults: profile.pruning.keepRecentToolResults + 1 };
	}
	if (tier === "fast") {
		const minCodePoints = Math.max(4096, Math.round(profile.pruning.minCodePoints * 0.75));
		let headCodePoints = profile.pruning.headCodePoints;
		let tailCodePoints = profile.pruning.tailCodePoints;
		const maxKept = Math.max(512, minCodePoints - 512);
		if (headCodePoints + tailCodePoints > maxKept) {
			const scale = maxKept / (headCodePoints + tailCodePoints);
			headCodePoints = Math.max(256, Math.floor(headCodePoints * scale));
			tailCodePoints = Math.max(256, Math.floor(tailCodePoints * scale));
		}
		return {
			...profile.pruning,
			pressureThresholdPercent: Math.max(60, profile.pruning.pressureThresholdPercent - 5),
			minCodePoints,
			headCodePoints,
			tailCodePoints,
		};
	}
	return profile.pruning;
}

export function resolveFrontierHarness(model: FrontierModelRef | undefined): FrontierHarnessProfile | undefined {
	const family = resolveFrontierFamily(model);
	return family ? FRONTIER_HARNESS_PROFILES[family] : undefined;
}

export function recommendedFrontierEffort(
	model: FrontierModelRef | undefined,
	intent: FrontierIntent,
): FrontierEffortLevel | undefined {
	const profile = resolveFrontierHarness(model);
	return profile?.effortByIntent[intent];
}
