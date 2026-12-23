import { pathToFileURL } from "node:url";
import { type ContextBudgetItemV2, fnv1aHex } from "./context-budget-governor-v2.ts";
import { heuristicTokenCount } from "./context-budget-headroom.ts";
import { scoreContextFileRelevance, scoreSkillRelevance } from "./context-budget-relevance.ts";
import { DEFAULT_TIER_POLICY_V2 } from "./context-budget-v2-types.ts";
import type { ContextFile } from "./context-file.ts";
import type { Skill } from "./skills.ts";

interface SystemPromptBudgetItemInput {
	readonly contextFiles: readonly ContextFile[];
	readonly skills: readonly Skill[];
	readonly includeSkills: boolean;
	readonly options: {
		readonly activeSkillNames?: readonly string[];
		readonly includeSkillInventory?: boolean;
		readonly includeFullContextFiles?: boolean;
		readonly maxInactiveSkills?: number;
		readonly queryContext?: string;
	};
}

const MIN_EXCERPT_CHARS = 400;
const MAX_INACTIVE_SKILLS = 15;
/** Part of a tier's ceiling that instruction files may fill; the rest covers pointers and the planner's margin. */
const INSTRUCTION_SHARE = 0.85;

/** One instruction file as it would be sent, priced with the planner's own counter. */
interface InstructionText {
	readonly file: ContextFile;
	readonly text: string;
	readonly tokens: number;
}

type TokenCount = (text: string) => number;

export function createSystemPromptBudgetItems(
	input: SystemPromptBudgetItemInput,
	resourceBudget: number,
	countTokens: TokenCount = heuristicTokenCount,
): ContextBudgetItemV2[] {
	const items: ContextBudgetItemV2[] = [];
	const instructions =
		input.options.includeFullContextFiles === false
			? new Map<ContextFile, InstructionText>()
			: fitInstructions(input.contextFiles, resourceBudget, countTokens);

	for (const contextFile of input.contextFiles) {
		const queryScore = scoreContextFileRelevance(
			{ path: contextFile.path, content: contextFile.content, isGlobal: contextFile.isGlobal ?? false },
			input.options.queryContext,
		);
		pushContextItems(items, contextFile, queryScore, instructions.get(contextFile));
	}

	const activeSkillNames = new Set(input.options.activeSkillNames ?? []);
	const visibleSkills = input.skills.filter(
		(skill) => !skill.disableModelInvocation || activeSkillNames.has(skill.name),
	);
	if (input.includeSkills && input.options.includeSkillInventory !== false && visibleSkills.length > 0) {
		pushSkillItems(items, visibleSkills, input.options);
	}
	return items;
}

function pushContextItems(
	items: ContextBudgetItemV2[],
	contextFile: ContextFile,
	queryScore: number,
	instructions: InstructionText | undefined,
): void {
	const scope = contextFile.isGlobal ? "parent" : "project";
	items.push({
		id: `context-pointer:${contextFile.path}`,
		tier: instructionTier(contextFile),
		priority: contextFile.isGlobal ? "hard" : "high",
		relevance: (contextFile.isGlobal ? 1 : 0.8) * 0.4 + queryScore * 0.6,
		text: renderContextPointer(contextFile, scope),
	});
	if (instructions === undefined) return;
	const { text, tokens } = instructions;
	items.push({
		id: `context-full:${contextFile.path}`,
		tier: instructionTier(contextFile),
		priority: contextFile.isGlobal ? "high" : "medium",
		relevance: (contextFile.isGlobal ? 0.9 : 0.6) * 0.4 + queryScore * 0.6,
		redundancyKey: contextFile.path,
		sourceRef: {
			uri: pathToFileURL(contextFile.path).href,
			contentHash: fnv1aHex(contextFile.content),
			retrievable: true,
		},
		text,
		tokenEstimate: tokens,
		// Rules the agent has to follow. A derived summary or pointer would score as a cheaper way to say the
		// same, so none is offered; a file that cannot be sent leaves the pointer item above in its place.
		representations: [{ kind: "full", text, estimatedTokens: tokens, fidelity: "exact" }],
	});
}

function instructionTier(contextFile: ContextFile): "system" | "current-files" {
	return contextFile.isGlobal ? "system" : "current-files";
}

/** Every file in full while its tier has room; otherwise the largest ones shrink to what the others leave. */
function fitInstructions(
	contextFiles: readonly ContextFile[],
	resourceBudget: number,
	countTokens: TokenCount,
): ReadonlyMap<ContextFile, InstructionText> {
	const fitted = new Map<ContextFile, InstructionText>();
	// The planner reports a budget that is not a number and then plans with none.
	const budget = Number.isFinite(resourceBudget) ? Math.max(0, resourceBudget) : 0;
	for (const tier of ["system", "current-files"] as const) {
		const bySize = contextFiles
			.filter((file) => instructionTier(file) === tier)
			.map((file) => renderInstructions(file, file.content, countTokens))
			.sort((a, b) => a.tokens - b.tokens);
		let room = budget * DEFAULT_TIER_POLICY_V2[tier].ceilingPct * INSTRUCTION_SHARE;
		for (const [position, whole] of bySize.entries()) {
			const share = room / (bySize.length - position);
			const fit = whole.tokens <= share ? whole : excerptWithin(whole, share, countTokens);
			fitted.set(whole.file, fit);
			room -= fit.tokens;
		}
	}
	return fitted;
}

function excerptWithin(whole: InstructionText, tokens: number, countTokens: TokenCount): InstructionText {
	const { content } = whole.file;
	let chars = Math.max(MIN_EXCERPT_CHARS, Math.floor((content.length * tokens) / whole.tokens));
	while (chars < content.length) {
		const excerpt = renderInstructions(whole.file, boundedExcerpt(content, chars), countTokens);
		if (excerpt.tokens <= tokens || chars === MIN_EXCERPT_CHARS) return excerpt;
		// The start and the end can cost more per character than the file does on average.
		chars = Math.max(MIN_EXCERPT_CHARS, Math.floor(chars * 0.9));
	}
	return whole;
}

function renderInstructions(file: ContextFile, content: string, countTokens: TokenCount): InstructionText {
	const tagName = file.isGlobal ? "parent_instructions" : "project_instructions";
	const truncated = content.length < file.content.length ? " truncated=true" : "";
	const text = `<${tagName} path="${escapeXml(file.path)}"${truncated}>\n${escapeXmlText(content)}\n</${tagName}>`;
	return { file, text, tokens: countTokens(text) };
}

function pushSkillItems(
	items: ContextBudgetItemV2[],
	visibleSkills: readonly Skill[],
	options: SystemPromptBudgetItemInput["options"],
): void {
	items.push({ id: "skill-header", tier: "skills", priority: "hard", text: renderSkillHeader() });
	const activeSkillNames = new Set(options.activeSkillNames ?? []);
	const maxInactive = options.maxInactiveSkills ?? MAX_INACTIVE_SKILLS;
	for (const skill of visibleSkills.filter((skill) => activeSkillNames.has(skill.name))) {
		items.push(renderSkillBudgetItem(skill, "hard", 1));
	}

	const sortedInactive = visibleSkills
		.filter((skill) => !activeSkillNames.has(skill.name))
		.map((skill) => ({ skill, relevance: scoreSkillRelevance(skill, options.queryContext) }))
		.sort((a, b) => b.relevance - a.relevance);
	for (const { skill, relevance } of sortedInactive.slice(0, maxInactive)) {
		items.push(renderSkillBudgetItem(skill, "low", Math.max(0.25, relevance)));
	}
	items.push({ id: "skill-footer", tier: "skills", priority: "hard", text: "</available_skills>" });

	const omittedInactiveCount = sortedInactive.length - Math.min(sortedInactive.length, maxInactive);
	if (omittedInactiveCount > 0) {
		items.push({
			id: "skill-omitted-summary",
			tier: "skills",
			priority: "low",
			relevance: 0.1,
			text: `<!-- ${omittedInactiveCount} additional skills available. Use 'read' to load a specific skill file when a task matches. -->`,
		});
	}
}

function renderSkillBudgetItem(skill: Skill, priority: "hard" | "low", relevance: number): ContextBudgetItemV2 {
	return {
		id: `skill:${skill.name}`,
		tier: "skills",
		priority,
		relevance,
		redundancyKey: skill.name,
		text: renderSkillEntry(skill, priority === "hard"),
	};
}

function renderContextPointer(contextFile: ContextFile, scope: string): string {
	const marker = contextFile.containsJailbreak ? " sanitized=true" : "";
	return `<context_file_pointer scope="${escapeXml(scope)}" path="${escapeXml(contextFile.path)}"${marker} chars="${contextFile.content.length}" />`;
}

function boundedExcerpt(content: string, excerptChars: number): string {
	const headChars = Math.floor(excerptChars * 0.7);
	const tailChars = excerptChars - headChars;
	let head = content.slice(0, headChars);
	const lastSpace = head.search(/\s+\S*$/);
	if (lastSpace > headChars * 0.5) {
		head = head.slice(0, lastSpace);
	}
	let tail = content.slice(-tailChars);
	const firstSpace = tail.search(/\S+\s+/);
	if (firstSpace > 0 && firstSpace < tailChars * 0.5) {
		tail = tail.slice(firstSpace).trimStart();
	}
	return `${head}\n\n[...context-budget excerpt omitted ${content.length - excerptChars} chars...]\n\n${tail}`;
}

function renderSkillHeader(): string {
	return [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		"Use the read tool to load a skill's file when the task matches its description.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		"<available_skills>",
	].join("\n");
}

function renderSkillEntry(skill: Skill, active = false): string {
	return [
		"  <skill>",
		`    <name>${escapeXml(skill.name)}</name>`,
		`    <description>${escapeXml(skill.description)}</description>`,
		...(active ? ["    <activation>active</activation>"] : []),
		`    <location>${escapeXml(skill.filePath)}</location>`,
		"  </skill>",
	].join("\n");
}

export function escapeXmlText(str: string): string {
	return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeXml(str: string): string {
	return escapeXmlText(str).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
