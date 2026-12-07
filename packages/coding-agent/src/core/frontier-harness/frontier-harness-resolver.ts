/**
 * Deterministic model-identity resolver for OMK's 10 frontier model harnesses.
 *
 * Matches explicit native providers or canonical model leaf IDs (including gateway
 * namespaces such as OpenRouter, Bedrock, Vertex, Nvidia, OpenCode-Go) while never
 * guessing anonymous aliases like `auto` or inferring from provider display names.
 */
import { FRONTIER_HARNESS_PROFILES } from "./frontier-harness-profiles.ts";
import {
	FRONTIER_HARNESS_ENV,
	type FrontierEffortLevel,
	type FrontierFamilyId,
	type FrontierHarnessProfile,
	type FrontierIntent,
	type FrontierModelRef,
} from "./frontier-harness-types.ts";

const ANONYMOUS_ALIASES = new Set(["auto", "default", "router", "best"]);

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
	moonshot: "kimi",
	"kimi-coding": "kimi",
	zai: "glm",
	zhipu: "glm",
	minimax: "minimax",
	"minimax-cn": "minimax",
};

/** Ordered leaf-ID matchers (specific prefixes like `deepseek-r1-distill-qwen` before `qwen`). */
const LEAF_MATCHERS: ReadonlyArray<{ readonly family: FrontierFamilyId; readonly pattern: RegExp }> = [
	{ family: "deepseek", pattern: /^deepseek[-_.](?:v\d|r\d|(?:chat|reasoner|flash|pro|coder)(?:$|[-_.:]))/i },
	{ family: "claude", pattern: /^(?:anthropic\.)?claude[-_.](?:opus|sonnet|haiku|3|4|5)/i },
	{ family: "openai-codex", pattern: /^(?:gpt-[56](?:$|[-_.:])|o[34](?:$|[-_.:])|codex(?:$|[-_.:]))/i },
	{ family: "gemini", pattern: /^gemini[-_.](?:2|3|pro|flash)/i },
	{ family: "grok", pattern: /^grok[-_.](?:3|4|5|code|beta)/i },
	{ family: "devin", pattern: /^swe[-_.]?2(?:$|[-_.:])/i },
	{ family: "kimi", pattern: /^kimi[-_.](?:k\d|latest|thinking)/i },
	{ family: "glm", pattern: /^glm[-_.](?:4|5)/i },
	{ family: "qwen", pattern: /^(?:qwen[-_.]?(?:2\.5|3)|qwq)(?:$|[-_.:])/i },
	{ family: "minimax", pattern: /^minimax[-_.](?:m\d|text|01)/i },
];

export function isFrontierHarnessEnabled(
	env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return env[FRONTIER_HARNESS_ENV]?.trim() === "1";
}

function normalizeLeafId(modelId: string): string {
	const withoutNamespace = modelId.slice(modelId.lastIndexOf("/") + 1).trim();
	// Strip OpenRouter-style tier suffixes like `:free` or `:thinking` for matching.
	const colon = withoutNamespace.indexOf(":");
	return (colon === -1 ? withoutNamespace : withoutNamespace.slice(0, colon)).toLowerCase();
}

export function resolveFrontierFamily(model: FrontierModelRef | undefined): FrontierFamilyId | undefined {
	if (!model) return undefined;
	const leaf = normalizeLeafId(model.id);
	if (!leaf || ANONYMOUS_ALIASES.has(leaf)) return undefined;

	// Leaf ID wins over provider so gateway routes (openrouter, bedrock, vertex, cursor) pick the true family.
	for (const { family, pattern } of LEAF_MATCHERS) {
		if (pattern.test(leaf)) return family;
	}

	const provider = model.provider.trim().toLowerCase();
	return NATIVE_PROVIDER_FAMILY[provider];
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
