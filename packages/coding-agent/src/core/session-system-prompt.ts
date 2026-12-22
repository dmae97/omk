import type { ContextFile } from "./context-file.ts";
import { SKILL_SEARCH_TOOL_NAME } from "./skill-search-mode.ts";
import type { Skill } from "./skills.ts";
import { type BuildSystemPromptOptions, buildSystemPromptPlan } from "./system-prompt.ts";
import { isToolMorphingEnabled, type MorphModelRef, resolveMorphDialectSpec } from "./tool-morphing/index.ts";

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

/**
 * Pure assembly of the session system-prompt plan: tool filtering, snippet and
 * guideline collection, and append-section joining. Callers resolve side effects
 * (resource loader reads, provider playbook files) and pass them in.
 *
 * Everything the prompt depends on goes into `options`: a turn renders its prompt from them again
 * (`prepareMessageStart`), so text added to the result here would never be sent.
 */
export function assembleSessionSystemPrompt(input: SessionSystemPromptInput): SessionSystemPromptAssembly {
	const activeToolNames = input.toolNames.filter((name) => input.hasTool(name));
	// Requests carry the model family's own edit tool in place of `edit` (`morphToolsForTurn`).
	const editDialect =
		isToolMorphingEnabled(input.env) && activeToolNames.includes("edit")
			? resolveMorphDialectSpec(input.model)
			: undefined;
	const selectedTools = editDialect
		? [...new Set(activeToolNames.map((name) => (name === "edit" ? editDialect.toolName : name)))]
		: activeToolNames;
	const toolSnippets: Record<string, string> = {};
	const promptGuidelines: string[] = [];
	for (const name of selectedTools) {
		if (name === editDialect?.toolName) {
			toolSnippets[name] = editDialect.promptDirective;
			continue;
		}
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
		selectedTools,
		toolSnippets,
		promptGuidelines,
		contextBudget: input.contextBudget,
		// Spec 050: search mode only when the session decided it and our fixed tool is active.
		...(input.skillSearch === true && selectedTools.includes(SKILL_SEARCH_TOOL_NAME) ? { skillSearch: true } : {}),
	};
	return { options, ...buildSystemPromptPlan(options) };
}

export function defaultActiveSkillNames(skills: readonly Skill[], names: readonly string[]): string[] {
	const userSkills = new Set(skills.filter((skill) => skill.sourceInfo.scope === "user").map((skill) => skill.name));
	return names.filter((name) => userSkills.has(name));
}
