/**
 * Spec 050 R6: keep per-prompt skill choices out of the system prompt after the first user prompt.
 *
 * The first user prompt of a session renders its skill choices into the system prompt exactly as before
 * (provider harness picks, explicit `!skill`, the contextBudget skill ranking), so a single `-p` request
 * is byte-identical to the pre-050 request. That choice is then frozen for the session. From the second
 * prompt on, the system prompt is rebuilt from the frozen choice and the prompt's own choice is sent as
 * one custom message after the user message, so the cacheable system prefix stays stable.
 */

import { createHash } from "node:crypto";
import { type ActiveSkillState, addActiveSkills } from "./active-skill-state.ts";
import { escapeXml } from "./context-budget-system-prompt-items.ts";
import { devinHarnessAutoApplyEnabled, isDevinProvider, selectDevinHarnessSkills } from "./devin-harness.ts";
import { grokHarnessAutoApplyEnabled, isGrokOAuthProvider, selectGrokHarnessSkills } from "./grok-harness.ts";
import { type CustomMessage, SKILL_SECTIONS_CUSTOM_TYPE } from "./messages.ts";
import { appendRunLog } from "./run-log.ts";
import { type AutoLoadStore, autoLoadSkills } from "./skill-auto-load.ts";
import { type HistoryMessage, rankRelevantSkills, recentUserPrompts } from "./skill-context-relevance.ts";
import { SkillSearchGate } from "./skill-search-gate.ts";
import { renderSkillSectionReports, type SkillSectionReport } from "./skill-section-report.ts";
import type { Skill } from "./skills.ts";
import { compactSkillDescription } from "./skills-prompt.ts";
import type { BuildSystemPromptOptions } from "./system-prompt.ts";

export const PROMPT_SKILLS_CUSTOM_TYPE = "prompt-skills";
/** Most relevant skills listed in the message when contextBudget is on (the system list keeps the first ranking). */
export const PROMPT_SKILLS_RELEVANT_LIMIT = 5;

export interface PromptSkillTurnInput {
	readonly base: BuildSystemPromptOptions;
	readonly provider: string | undefined;
	/** Settings defaults, caller-provided names and explicit `!skill` names for this prompt. */
	readonly selection: ActiveSkillState;
	/** The operator's `defaultActiveSkills` (already in `selection`); a change re-freezes like a rebuilt base. */
	readonly defaults: readonly string[];
	readonly skills: readonly Skill[];
	/** Text the provider harness ranks (the raw `!skill` text for bang invocations, as before). */
	readonly harnessQuery: string;
	/** Expanded prompt text, the contextBudget query. */
	readonly budgetQuery: string;
	/** Session history before this prompt; its last user prompts rank `<relevant_skills>` for a signal-less follow-up. */
	readonly history?: readonly HistoryMessage[];
	readonly contextPressure: () => boolean;
	readonly contextBudget: (query: string) => BuildSystemPromptOptions["contextBudget"];
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
}

export interface PromptSkillTurn {
	readonly options: BuildSystemPromptOptions;
	/** Sent right after the user message (empty on the first prompt). */
	readonly messages: readonly CustomMessage[];
}

interface FrozenChoice {
	/** The base options the choice was frozen against; a rebuilt base (tools, model, settings, reload) re-freezes. */
	readonly base: BuildSystemPromptOptions;
	readonly defaults: readonly string[];
	readonly names: readonly string[];
	readonly source: string | undefined;
	readonly budgetQuery: string;
}

type HarnessSource = "grok-harness" | "devin-harness";

/**
 * One per session: the first `turn()` freezes the skill choice that later system prompts are built from.
 * When the session rebuilds its base system prompt (tool, model or settings change, `/reload`) or the
 * operator's default active skills change, the system prompt changes anyway, so the next prompt's choice is
 * frozen again instead of sent as a message. A skill-search session (spec 050 AC 2) keeps its choice across a
 * base rebuild, so a `/reload` with the same resources rebuilds the same system prompt.
 */
export class PromptSkillFreeze {
	private frozen: FrozenChoice | undefined;
	private previousOptions: BuildSystemPromptOptions | undefined;
	/** Spec 050 skill-search decision, fixed tool and candidates for this session. */
	readonly skillSearch = new SkillSearchGate();

	/** Spec 117: the session store auto-loaded skill bodies are admitted into (none: auto-load never runs). */
	private readonly admission: (() => AutoLoadStore) | undefined;

	constructor(admission?: () => AutoLoadStore) {
		this.admission = admission;
	}

	/** R3 task start: the R6 plan plus, in an active session, one candidate message (not in workers, R7). */
	async turn(input: PromptSkillTurnInput, continuation = false): Promise<PromptSkillTurn> {
		if (
			continuation &&
			this.previousOptions &&
			this.frozen?.base === input.base &&
			sameNames(this.frozen.defaults, input.defaults)
		) {
			return { options: this.previousOptions, messages: [] };
		}
		const plan = this.planTurn(input);
		this.previousOptions = plan.options;
		const candidates = await this.skillSearch.candidates(input.budgetQuery, input.env, explicitSkillNames(input));
		const withCandidates = candidates ? { ...plan, messages: [...plan.messages, candidates] } : plan;
		const store = this.admission?.();
		let sections: readonly SkillSectionReport[] = [];
		const content = store
			? autoLoadSkills({
					store,
					skills: input.skills,
					query: input.budgetQuery,
					env: input.env,
					onSections: (reports) => {
						sections = reports;
					},
				})
			: undefined;
		if (content === undefined && sections.length === 0) return withCandidates;
		const timestamp = (input.now ?? Date.now)();
		const messages = [...withCandidates.messages];
		if (sections.length > 0) {
			messages.push({
				role: "custom",
				customType: SKILL_SECTIONS_CUSTOM_TYPE,
				content: renderSkillSectionReports(sections, this.skillSearch.active),
				display: true,
				details: { sections },
				timestamp,
			});
		}
		if (content !== undefined) {
			messages.push({ role: "custom", customType: PROMPT_SKILLS_CUSTOM_TYPE, content, display: false, timestamp });
		}
		return { ...withCandidates, messages };
	}

	/** System prompt options of a turn that no user prompt starts, such as a subagent's report: the kept choice. */
	messageTurn(input: Pick<PromptSkillTurnInput, "base" | "contextBudget">): BuildSystemPromptOptions {
		const kept = this.keptFor(input.base);
		return kept ? withChoice(input, kept) : input.base;
	}

	/** The frozen choice, unless the base it was made for has been rebuilt; a skill-search session keeps it then too. */
	private keptFor(base: BuildSystemPromptOptions): FrozenChoice | undefined {
		return this.frozen?.base === base || this.skillSearch.active ? this.frozen : undefined;
	}

	private planTurn(input: PromptSkillTurnInput): PromptSkillTurn {
		const env = input.env ?? process.env;
		const harness = selectProviderHarnessSkills(input, env);
		const current = harness ? addActiveSkills(input.selection, harness.names, harness.source) : input.selection;
		const kept = this.keptFor(input.base);
		const keep = kept !== undefined && sameNames(kept.defaults, input.defaults);
		const frozen: FrozenChoice = keep
			? { ...kept, base: input.base }
			: {
					base: input.base,
					defaults: input.defaults,
					names: current.names,
					source: current.source,
					budgetQuery: input.budgetQuery,
				};
		this.frozen = frozen;
		const options = withChoice(input, frozen);
		if (!keep) return { options, messages: [] };
		const activeChanged = !sameChoice(frozen, current);
		// In skill-search mode the budget renders no skill list, so there is nothing to supersede (R6).
		const relevant =
			budgetSkillsVisible(input.base) && !this.skillSearch.active
				? rankRelevantSkills(
						input.skills,
						input.budgetQuery,
						current.names,
						recentUserPrompts(input.history ?? []),
						PROMPT_SKILLS_RELEVANT_LIMIT,
					)
				: [];
		if (!activeChanged && relevant.length === 0) return { options, messages: [] };
		const active = activeChanged ? resolveSkills(input.skills, current.names) : undefined;
		if (active) logMove(harness?.source ?? "explicit", active, env);
		if (relevant.length > 0) logMove("context-budget", relevant, env);
		const message: CustomMessage = {
			role: "custom",
			customType: PROMPT_SKILLS_CUSTOM_TYPE,
			content: renderPromptSkillsMessage(active, current.source ?? harness?.source, relevant),
			display: false,
			timestamp: (input.now ?? Date.now)(),
		};
		return { options, messages: [message] };
	}
}

function selectProviderHarnessSkills(
	input: PromptSkillTurnInput,
	env: NodeJS.ProcessEnv,
): { names: readonly string[]; source: HarnessSource } | undefined {
	if (isGrokOAuthProvider(input.provider) && grokHarnessAutoApplyEnabled(env)) {
		const options = { contextPressure: input.contextPressure() };
		return { names: selectGrokHarnessSkills(input.harnessQuery, input.skills, options), source: "grok-harness" };
	}
	if (isDevinProvider(input.provider) && devinHarnessAutoApplyEnabled(env)) {
		const options = { contextPressure: input.contextPressure() };
		return { names: selectDevinHarnessSkills(input.harnessQuery, input.skills, options), source: "devin-harness" };
	}
	return undefined;
}

function withChoice(
	{ base, contextBudget }: Pick<PromptSkillTurnInput, "base" | "contextBudget">,
	choice: FrozenChoice,
): BuildSystemPromptOptions {
	return {
		...base,
		contextBudget: contextBudget(choice.budgetQuery),
		activeSkillNames: choice.names,
		activeSkillSource: choice.source,
	};
}

function sameChoice(frozen: FrozenChoice, current: ActiveSkillState): boolean {
	return frozen.source === current.source && sameNames(frozen.names, current.names);
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((name, i) => b[i] === name);
}

/** contextBudget renders a skill list only when it is on and the session has the `read` tool. */
function budgetSkillsVisible(base: BuildSystemPromptOptions): boolean {
	return base.contextBudget !== undefined && (!base.selectedTools || base.selectedTools.includes("read"));
}

function resolveSkills(skills: readonly Skill[], names: readonly string[]): Skill[] {
	const byName = new Map(skills.map((skill) => [skill.name, skill]));
	return names.map((name) => byName.get(name)).filter((skill): skill is Skill => skill !== undefined);
}

/**
 * 058 R4 `explicitSkills`: this prompt's `!skill` / `/skill:` names, that is the selection without the
 * operator's `defaultActiveSkills` (a default that is also named explicitly counts as a default).
 */
export function explicitSkillNames(input: Pick<PromptSkillTurnInput, "selection" | "defaults">): string[] {
	const defaults = new Set(input.defaults);
	return input.selection.names.filter((name) => !defaults.has(name));
}

/**
 * Fixed layout. `active` (when the prompt's active set differs from the frozen one) uses the same entry
 * rules as the system prompt's `<active_skills>`; an empty list means none of them apply to this prompt.
 */
export function renderPromptSkillsMessage(
	active: readonly Skill[] | undefined,
	source: string | undefined,
	relevant: readonly Skill[],
): string {
	const lines = [
		"<prompt_skills>",
		"Skills for this prompt. Only the most recent <prompt_skills> applies; earlier ones are superseded. They take precedence over the <active_skills> and <available_skills> choices in the system prompt, which were made for the first prompt of this session. Apply only when relevant and read full instructions before use.",
	];
	if (active) {
		lines.push(`<active_skills source="${escapeXml(source ?? "prompt")}">`);
		if (active.length === 0) lines.push("No skills are active for this prompt.");
		for (const skill of active) {
			lines.push(`  <name>${escapeXml(skill.name)}</name>`);
			if (skill.disableModelInvocation) lines.push(`  <location>${escapeXml(skill.filePath)}</location>`);
		}
		lines.push("</active_skills>");
	}
	if (relevant.length > 0) {
		lines.push("<relevant_skills>");
		for (const skill of relevant) {
			lines.push(
				"  <skill>",
				`    <name>${escapeXml(skill.name)}</name>`,
				`    <description>${escapeXml(compactSkillDescription(skill.description))}</description>`,
				`    <location>${escapeXml(skill.filePath)}</location>`,
				"  </skill>",
			);
		}
		lines.push("</relevant_skills>");
	}
	lines.push("</prompt_skills>");
	return lines.join("\n");
}

/** Spec 050 R8 `harness-move`: hashes and counts only. */
function logMove(
	source: HarnessSource | "explicit" | "context-budget",
	skills: readonly Skill[],
	env: NodeJS.ProcessEnv,
) {
	appendRunLog(
		"skill-select",
		{ type: "harness-move", source, k: skills.length, skillHashes: skills.map((skill) => shortHash(skill.name)) },
		{ env },
	);
}

export function shortHash(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}
