import { isExcludedNonCodingLeaf, normalizeFrontierLeafId } from "./frontier-harness/frontier-harness-resolver.ts";
import { PROMPT_PRESET_IDS, PROMPT_PRESETS, type PromptPreset, type PromptPresetId } from "./prompt-preset-profiles.ts";

export { PROMPT_PRESET_IDS, type PromptPreset, type PromptPresetId };

// Exact ids only: Astra guidance is validated per release, so new variants are opted in explicitly.
// GPT-6.2 Sol and Astra share one Codex instructions template; the Pro ids are their OpenRouter variants.
const ASTRA_PRESET_MODEL_IDS: ReadonlySet<string> = new Set([
	"gpt-6-astra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.2-astra-pro",
	"gpt-6.2-sol-pro",
]);

const BEDROCK_OPENAI_PREFIX = /^(?:(?:us-gov|us|eu|au|jp|in|apac|global)\.)?openai\./;
// DeepSeek models are owned by default-on `OMK_DEEPSEEK_HARNESS`, so never assign a conflicting preset.
const DEEPSEEK_LEAF_PATTERN = /^deepseek(?:$|[-_.])/i;
// Non-Astra OpenAI/GPT models stay unmapped by default so `OMK_FRONTIER_HARNESS=0` preserves G0 parity.
const OPENAI_LEAF_PATTERN =
	/^(?:gpt[-_.](?:4|5|6|oss|astra|sol|luna|terra|chat|mini|latest|daybreak)|o[1345](?:$|[-_.])|codex(?:$|[-_.]))/i;

const LEAF_MATCHERS: ReadonlyArray<{ readonly id: PromptPresetId; readonly pattern: RegExp }> = [
	{ id: "kimi-k3", pattern: /^kimi[-_.]?k3(?:$|[-_.])/i },
	{ id: "kimi", pattern: /^kimi(?:$|[-_.])/i },
	{ id: "glm", pattern: /^glm(?:$|[-_.])/i },
	{ id: "grok", pattern: /^grok[-_.](?:3|4|5|code|beta|build|latest)/i },
	{ id: "claude", pattern: /^claude(?:$|[-_.])/i },
	{ id: "gemini", pattern: /^gemini[-_.](?:2|3|4|5|pro|flash|neon|argon|carbon|hydrogen)/i },
	{ id: "devin", pattern: /^swe[-_.]?[123](?:$|[-_.])/i },
	{
		id: "mistral",
		pattern:
			/^(?:devstral|codestral|magistral|mistral[-_.](?:large|medium|small|next)|ministral|labs-devstral)(?:$|[-_.])/i,
	},
	{
		id: "qwen",
		pattern: /^(?:qwen[-_.]?(?:2\.5|3(?:p\d+)?|4)|qwen[-_.](?:plus|max|coder|next|vl)|qwq)(?:$|[-_.])/i,
	},
	{ id: "minimax", pattern: /^minimax[-_.](?:m\d|text|01|latest)/i },
	{ id: "mimo", pattern: /^mimo[-_.](?:v\d|pro|flash|rl)/i },
	{ id: "seed", pattern: /^(?:seed[-_.]?[12]|doubao[-_.](?:seed|pro|lite|code|1\.5|1\.6|2))/i },
	{ id: "stepfun", pattern: /^step[-_.]?(?:2|3|4|5)(?:$|[-_.])/i },
];

const PROVIDER_PRESET_FALLBACK: Readonly<Record<string, PromptPresetId>> = {
	anthropic: "claude",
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

export function resolvePromptPreset(modelId: string | undefined): PromptPreset | undefined {
	if (!modelId) return undefined;
	const rawLeaf = modelId.slice(modelId.lastIndexOf("/") + 1);
	const astraCandidate = rawLeaf.replace(BEDROCK_OPENAI_PREFIX, "");
	if (ASTRA_PRESET_MODEL_IDS.has(astraCandidate)) return PROMPT_PRESETS["gpt-6-astra"];

	const leaf = normalizeFrontierLeafId(modelId);
	if (isExcludedNonCodingLeaf(leaf)) return undefined;
	if (DEEPSEEK_LEAF_PATTERN.test(leaf) || OPENAI_LEAF_PATTERN.test(leaf)) return undefined;

	const leafMatch = LEAF_MATCHERS.find(({ pattern }) => pattern.test(leaf));
	if (leafMatch) return PROMPT_PRESETS[leafMatch.id];

	const slashIdx = modelId.indexOf("/");
	if (slashIdx === -1) return undefined;
	const provider = modelId.slice(0, slashIdx).trim().toLowerCase();
	if (provider === "kimi-coding" && /^k3(?:$|[-_.])/.test(leaf)) {
		return PROMPT_PRESETS["kimi-k3"];
	}
	const fallbackId = PROVIDER_PRESET_FALLBACK[provider];
	return fallbackId ? PROMPT_PRESETS[fallbackId] : undefined;
}
