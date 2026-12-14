import type { ContextFile } from "./context-file.ts";
import {
	buildCore4InitialPromptPrefix,
	type DeferredCapabilityCategory,
	isCore4LazySchemaEnabled,
} from "./core4-lazy-schema.ts";
import { SKILL_SEARCH_TOOL_NAME } from "./skill-search-mode.ts";
import type { Skill } from "./skills.ts";
import { type BuildSystemPromptOptions, type BuiltSystemPrompt, buildSystemPromptPlan } from "./system-prompt.ts";
import {
	formatMorphedPromptAppendix,
	isToolMorphingEnabled,
	type MorphModelRef,
	resolveModelMorphFamily,
	resolveMorphDialectSpec,
} from "./tool-morphing/index.ts";

export function normalizePromptSnippet(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const oneLine = text
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return oneLine.length > 0 ? oneLine : undefined;
}

export function normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
	if (!guidelines || guidelines.length === 0) return [];
	const unique = new Set<string>();
	for (const guideline of guidelines) {
		const normalized = guideline.trim();
		if (normalized.length > 0) unique.add(normalized);
	}
	return Array.from(unique);
}

export interface SessionSystemPromptInput {
	readonly cwd: string;
	readonly toolNames: readonly string[];
	readonly hasTool: (name: string) => boolean;
	readonly toolPromptSnippets: ReadonlyMap<string, string>;
	readonly toolPromptGuidelines: ReadonlyMap<string, readonly string[]>;
	readonly customPrompt?: string;
	readonly appendSystemPrompt?: readonly string[];
	readonly providerAppend?: string;
	readonly skills: readonly Skill[];
	readonly activeSkillNames?: readonly string[];
	readonly activeSkillSource?: string;
	readonly contextFiles: readonly ContextFile[];
	readonly contextBudget?: BuildSystemPromptOptions["contextBudget"];
	/**
	 * Spec 050: the session's own skill-search decision (`SkillSearchGate.active`). A tool that
	 * merely has the name `skill_search` (extension, MCP) never switches the prompt to search mode.
	 */
	readonly skillSearch?: boolean;
	readonly model?: MorphModelRef;
	readonly env?: NodeJS.ProcessEnv;
}

export interface SessionSystemPromptAssembly {
	readonly options: BuildSystemPromptOptions;
	readonly prompt: string;
	readonly cacheBoundary: number;
}

function classifySkillCategory(skill: Skill): DeferredCapabilityCategory {
	const name = skill.name.toLowerCase();
	if (name.startsWith("pstack") || name.includes("poteto")) return "pstack";
	if (name.includes("book-to-skill")) return "book-to-skill";
	if (name.includes("subagent")) return "subagent";
	return "extension";
}

function formatCore4DynamicTail(input: SessionSystemPromptInput, appendSystemPrompt: string | undefined): string[] {
	const tail: string[] = [];
	if (appendSystemPrompt) tail.push(appendSystemPrompt);
	for (const file of input.contextFiles) {
		const tag = file.isGlobal ? "parent_instructions" : "project_instructions";
		tail.push(`<${tag} path="${file.path}">\n${file.content}\n</${tag}>`);
	}
	if (input.activeSkillNames && input.activeSkillNames.length > 0) {
		tail.push(`<active_skills>${input.activeSkillNames.join(", ")}</active_skills>`);
	}
	return tail;
}

/**
 * Pure assembly of the session system-prompt plan: tool filtering, snippet and
 * guideline collection, and append-section joining. Callers resolve side effects
 * (resource loader reads, provider playbook files) and pass them in.
 */
export function assembleSessionSystemPrompt(input: SessionSystemPromptInput): SessionSystemPromptAssembly {
	const validToolNames = input.toolNames.filter((name) => input.hasTool(name));
	const toolSnippets: Record<string, string> = {};
	const promptGuidelines: string[] = [];
	for (const name of validToolNames) {
		const snippet = input.toolPromptSnippets.get(name);
		if (snippet) toolSnippets[name] = snippet;
		const toolGuidelines = input.toolPromptGuidelines.get(name);
		if (toolGuidelines) promptGuidelines.push(...toolGuidelines);
	}

	const appendParts = [...(input.appendSystemPrompt ?? [])];
	if (input.providerAppend) appendParts.push(input.providerAppend);
	const appendSystemPrompt = appendParts.length > 0 ? appendParts.join("\n\n") : undefined;

	const options: BuildSystemPromptOptions = {
		cwd: input.cwd,
		skills: [...input.skills],
		activeSkillNames: input.activeSkillNames ? [...input.activeSkillNames] : undefined,
		activeSkillSource: input.activeSkillSource,
		contextFiles: [...input.contextFiles],
		customPrompt: input.customPrompt,
		appendSystemPrompt,
		selectedTools: validToolNames,
		toolSnippets,
		promptGuidelines,
		contextBudget: input.contextBudget,
		// Spec 050: search mode only when the session decided it and our fixed tool is active.
		...(input.skillSearch === true && validToolNames.includes(SKILL_SEARCH_TOOL_NAME) ? { skillSearch: true } : {}),
	};

	const env = input.env ?? process.env;
	if (!input.customPrompt && isCore4LazySchemaEnabled(env)) {
		const family = resolveModelMorphFamily(input.model);
		const dialect = resolveMorphDialectSpec(input.model);
		const core4 = buildCore4InitialPromptPrefix({
			cwd: input.cwd,
			editToolName: isToolMorphingEnabled(env) ? dialect.toolName : "edit",
			deferredCatalog: input.skills.map((skill) => ({
				name: skill.name,
				category: classifySkillCategory(skill),
				summary: skill.description ?? "",
			})),
			activeTailSchemas: formatCore4DynamicTail(input, appendSystemPrompt),
		});
		const prompt = isToolMorphingEnabled(env) ? formatMorphedPromptAppendix(family, core4.prompt) : core4.prompt;
		return { options, prompt, cacheBoundary: core4.cacheBoundary };
	}

	const built: BuiltSystemPrompt = buildSystemPromptPlan(options);
	const prompt = isToolMorphingEnabled(env)
		? formatMorphedPromptAppendix(resolveModelMorphFamily(input.model), built.prompt)
		: built.prompt;
	return { options, prompt, cacheBoundary: built.cacheBoundary };
}

export function defaultActiveSkillNames(skills: readonly Skill[], names: readonly string[]): string[] {
	const userSkills = new Set(skills.filter((skill) => skill.sourceInfo.scope === "user").map((skill) => skill.name));
	return names.filter((name) => userSkills.has(name));
}
