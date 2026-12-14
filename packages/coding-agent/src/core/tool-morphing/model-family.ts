import type { ModelMorphFamily, PatchDialect } from "omk-protocol";

export interface MorphModelRef {
	readonly provider?: string;
	readonly id?: string;
}

export interface MorphDialectSpec {
	readonly family: ModelMorphFamily;
	readonly dialect: PatchDialect;
	readonly toolName: "apply_patch" | "str_replace" | "edit";
	readonly supportsFuzzyIndent: boolean;
	readonly promptDirective: string;
}

export const MORPH_DIALECT_SPECS: Readonly<Record<ModelMorphFamily, MorphDialectSpec>> = Object.freeze({
	codex: {
		family: "codex",
		dialect: "v4a-apply-patch",
		toolName: "apply_patch",
		supportsFuzzyIndent: false,
		promptDirective:
			"Edit files with apply_patch using V4A patch syntax (*** Begin Patch / *** Update File: <path> / @@ / -old / +new / *** End Patch). Keep patches minimal and direct.",
	},
	"claude-glm-kimi": {
		family: "claude-glm-kimi",
		dialect: "str-replace",
		toolName: "str_replace",
		supportsFuzzyIndent: false,
		promptDirective:
			"Edit files with str_replace(path, old_string, new_string, start_line?). Match old_string verbatim and include start_line when a snippet repeats.",
	},
	"qwen-deepseek": {
		family: "qwen-deepseek",
		dialect: "search-replace-fence",
		toolName: "edit",
		supportsFuzzyIndent: true,
		promptDirective:
			"Edit files with SEARCH/REPLACE blocks (<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE). Block-boundary indentation is normalized automatically.",
	},
});

const CODEX_PROVIDER_RE = /^openai-codex(?:-|$)/i;
const CODEX_MODEL_RE = /(?:^|[-/])(?:codex|gpt-5|gpt-6|o1|o3|o4)(?:[-.]|$)/i;
const QWEN_DEEPSEEK_PROVIDER_RE = /^(?:ollama|vllm|lmstudio|llama\.?cpp|local|deepseek|qwen)(?:-|$)/i;
const QWEN_DEEPSEEK_MODEL_RE = /(?:qwen|deepseek|gguf|coder-v2|coder-2\.5|coder-3)/i;

/** Classify a provider/model pair into its pretraining-aligned edit dialect family. */
export function resolveModelMorphFamily(model: MorphModelRef | undefined): ModelMorphFamily {
	const provider = model?.provider?.trim().toLowerCase() ?? "";
	const id = model?.id?.trim().toLowerCase() ?? "";

	if (CODEX_PROVIDER_RE.test(provider)) return "codex";
	if ((provider === "openai" || provider === "") && CODEX_MODEL_RE.test(id)) return "codex";
	if (QWEN_DEEPSEEK_PROVIDER_RE.test(provider) || QWEN_DEEPSEEK_MODEL_RE.test(id)) return "qwen-deepseek";
	return "claude-glm-kimi";
}

export function resolveMorphDialectSpec(model: MorphModelRef | undefined): MorphDialectSpec {
	return MORPH_DIALECT_SPECS[resolveModelMorphFamily(model)];
}

export function formatMorphedPromptAppendix(family: ModelMorphFamily, systemPrompt: string): string {
	const tag = `<tool_morph family="${family}">`;
	if (systemPrompt.includes(tag)) return systemPrompt;
	const spec = MORPH_DIALECT_SPECS[family];
	return `${systemPrompt}\n\n${tag}\n- Dialect: ${spec.dialect} (${spec.toolName})\n- ${spec.promptDirective}\n</tool_morph>`;
}
