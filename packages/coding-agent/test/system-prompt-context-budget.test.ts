import { describe, expect, it } from "vitest";
import { createMemoryContextBudgetCacheProviderV2 } from "../src/core/context-budget-governor-v2.ts";
import { renderSystemPromptBudgetedResources } from "../src/core/context-budget-system-prompt.ts";
import type { Skill } from "../src/core/skills.ts";
import type { SourceInfo } from "../src/core/source-info.ts";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";

const sourceInfo: SourceInfo = {
	source: "test",
	scope: "project",
	origin: "top-level",
	path: "/skills/test",
};

function makeSkill(index: number): Skill {
	return {
		name: `skill-${index}`,
		description: `Description for skill ${index}. ${"extra detail ".repeat(30)}`,
		filePath: `/skills/skill-${index}/SKILL.md`,
		baseDir: `/skills/skill-${index}`,
		sourceInfo,
		disableModelInvocation: false,
		contentHash: `hash-${index}`,
	};
}

describe("buildSystemPrompt context budget", () => {
	it("preserves legacy output when no budget is supplied", () => {
		const legacy = buildSystemPrompt({
			selectedTools: ["read"],
			contextFiles: [],
			skills: [makeSkill(0)],
			cwd: "/repo",
		});

		expect(legacy).toContain("<available_skills>");
		expect(legacy).toContain("Description for skill 0");
		expect(legacy).not.toContain("<context_budget>");
	});

	it("renders compact model-facing budget metadata when there are no resource items", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [],
			skills: [],
			cwd: "/repo",
			contextBudget: { maxPromptTokens: 6000 },
		});

		expect(prompt).toContain("<context_budget>");
		expect(prompt).toContain(
			'<token_optimizer optimizer_id="legacy-token-optimizer" status="quarantined_compatibility" active="false" active_context_budget_optimizer="context-budget-v2" compatibility_only="true" />',
		);
		expect(prompt).not.toContain("<decision_observability>");
		expect(prompt).not.toContain('<counts selected="0"');
		expect(prompt).toContain("Current working directory: /repo");
	});

	it("keeps invalid-budget diagnostics isolated from the plan cache", () => {
		for (const invalidFirst of [false, true]) {
			const cacheProvider = createMemoryContextBudgetCacheProviderV2();
			const render = (responseReserveTokens: number) =>
				buildSystemPrompt({
					selectedTools: ["read"],
					toolSnippets: { read: "Read files" },
					contextFiles: [],
					skills: [],
					cwd: "/repo",
					contextBudget: { maxPromptTokens: 6000, responseReserveTokens, cacheProvider },
				});
			const first = render(invalidFirst ? Number.NaN : 0);
			const second = render(invalidFirst ? 0 : Number.NaN);
			const invalid = invalidFirst ? first : second;
			const valid = invalidFirst ? second : first;

			expect(invalid).toContain("<reason>invalid_budget</reason>");
			expect(valid).not.toContain("<reason>invalid_budget</reason>");
			expect(valid).not.toContain("<decision_observability>");
		}
	});

	it("keeps full diagnostics for invalid empty-resource budgets", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [],
			skills: [],
			cwd: "/repo",
			contextBudget: { maxPromptTokens: 6000, responseReserveTokens: Number.NaN },
		});

		expect(prompt).toContain("<decision_observability>");
		expect(prompt).toContain("<emergency>true</emergency>");
		expect(prompt).toContain("<reason>invalid_budget</reason>");
	});

	it("refuses an infeasible hard parent context rather than sending an oversized prompt", () => {
		const options = {
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [{ path: "/repo/AGENTS.md", content: "PRIVATE_HARD_CONTEXT", isGlobal: true }],
			skills: [],
			cwd: "/repo",
			contextBudget: { maxPromptTokens: 1, includeFullContextFiles: false },
		};
		let failure: unknown;
		try {
			buildSystemPrompt(options);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(RangeError);
		if (failure instanceof Error) {
			expect(failure.message).toMatch(/context_budget\.hard_pin_over_capacity \(required=\d+, available=\d+\)/u);
			expect(failure.message).not.toContain("PRIVATE_HARD_CONTEXT");
		}
		const admitted = buildSystemPrompt({
			...options,
			contextBudget: { maxPromptTokens: 6000, includeFullContextFiles: false },
		});
		expect(admitted).toContain('<context_file_pointer scope="parent"');
	});

	it("keeps full observability when resource items exist but none fit", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [{ path: "/repo/AGENTS.md", content: "Important project context.", isGlobal: false }],
			skills: [],
			cwd: "/repo",
			contextBudget: { maxPromptTokens: 1, includeFullContextFiles: false },
		});

		expect(prompt).toContain("<decision_observability>");
		expect(prompt).toContain('<counts selected="0" omitted="1"');
		expect(prompt).toContain('<diagnostic_reasons count="1">');
		expect(prompt).toContain("<reason>omitted_high_priority</reason>");
	});

	it("limits resource inventory while keeping active skills and pointers", () => {
		const skills = Array.from({ length: 40 }, (_, index) => makeSkill(index));
		const prompt = buildSystemPrompt({
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [
				{
					path: "/repo/AGENTS.md",
					content: `SECRET_CONTEXT_BUDGET_RAW_RESOURCE_TEXT ${"Important project convention. ".repeat(200)}`,
					isGlobal: false,
				},
			],
			skills,
			cwd: "/repo",
			contextBudget: {
				maxPromptTokens: 1700,
				activeSkillNames: ["skill-0"],
				includeFullContextFiles: false,
			},
		});

		expect(prompt).toContain("<context_file_pointer");
		expect(prompt).toContain("<context_budget>");
		expect(prompt).toContain("<policy>context-budget-v2</policy>");
		expect(prompt).toContain("<decision_observability>");
		expect(prompt).toMatch(
			/<counts selected="\d+" omitted="\d+" pointer="\d+" compressed="\d+" full="\d+" retrieval_fallbacks="\d+" \/>/u,
		);
		expect(prompt).toMatch(/<tokens available="\d+" used="\d+" raw="\d+" omitted="\d+" token_savings="\d+" \/>/u);
		expect(prompt).toContain("<diagnostic_reasons");
		expect(prompt).toContain(
			'<token_optimizer optimizer_id="legacy-token-optimizer" status="quarantined_compatibility" active="false" active_context_budget_optimizer="context-budget-v2" compatibility_only="true" />',
		);
		expect(prompt).toContain("<name>skill-0</name>");
		expect(prompt).not.toContain("<name>skill-39</name>");
		expect(prompt).not.toContain("SECRET_CONTEXT_BUDGET_RAW_RESOURCE_TEXT");
		expect(prompt).toContain("Current working directory: /repo");
	});

	it("lets an operator pin an explicit-only skill without exposing other hidden skills", () => {
		const hiddenSkill = { ...makeSkill(0), name: "omk-loop", disableModelInvocation: true };
		const render = (activeSkillNames: readonly string[]) =>
			buildSystemPrompt({
				selectedTools: ["read"],
				toolSnippets: { read: "Read files" },
				contextFiles: [],
				skills: [hiddenSkill],
				cwd: "/repo",
				contextBudget: { maxPromptTokens: 6000, activeSkillNames },
			});

		expect(render([])).not.toContain("<name>omk-loop</name>");
		const pinned = render(["omk-loop"]);
		expect(pinned).toContain("<name>omk-loop</name>");
		expect(pinned).toContain("<activation>active</activation>");
	});

	it("escapes budgeted full context before prompt assembly", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [
				{
					path: `/repo/A&B"'.md`,
					content: "Markup: <example>fish & chips</example>.",
					isGlobal: false,
				},
			],
			skills: [],
			cwd: "/repo",
			contextBudget: {
				maxPromptTokens: 6000,
				includeFullContextFiles: true,
			},
		});

		expect(prompt).toContain(
			'<project_instructions path="/repo/A&amp;B&quot;&apos;.md">\nMarkup: &lt;example&gt;fish &amp; chips&lt;/example&gt;.\n</project_instructions>',
		);
		expect(prompt).not.toContain("Markup: <example>");
		expect(prompt.indexOf("<runtime_trust_boundary>")).toBeLessThan(prompt.indexOf("<project_instructions"));
	});

	it("reports cache decisions on the plan and keeps them out of the prompt", () => {
		const cacheProvider = createMemoryContextBudgetCacheProviderV2();
		const budget = {
			maxPromptTokens: 1700,
			cacheProvider,
			includeFullContextFiles: false,
			queryContext: "cache surface",
		};
		const input = {
			selectedTools: ["read"],
			toolSnippets: { read: "Read files" },
			contextFiles: [
				{
					path: "/repo/cache.md",
					content: `SECRET_CACHE_SURFACE_TEXT ${"cache surface detail. ".repeat(200)}`,
					isGlobal: false,
				},
			],
			skills: [makeSkill(0)],
			cwd: "/repo",
			contextBudget: budget,
		};

		const render = () =>
			renderSystemPromptBudgetedResources({
				basePrompt: "base",
				contextFiles: input.contextFiles,
				skills: input.skills,
				includeSkills: true,
				options: budget,
			});
		const first = render();
		const second = render();

		expect(first.plan.observability.cache.planCache.hit).toBe(false);
		expect(first.plan.observability.cache.representationCache.misses).toBeGreaterThan(0);
		expect(second.plan.observability.cache.planCache.hit).toBe(true);
		expect(second.plan.observability.cache.representationCache.misses).toBe(0);
		expect(second.text).toBe(first.text);
		expect(second.text).not.toContain("SECRET_CACHE_SURFACE_TEXT");
		expect(buildSystemPrompt(input)).toBe(buildSystemPrompt(input));
	});

	describe("instruction files", () => {
		/** Rules in a row, so that a cut anywhere loses a numbered one. */
		const rules = (name: string, chars: number): string =>
			Array.from({ length: Math.ceil(chars / 60) }, (_, index) => `- ${name} rule ${index}: ${"keep it ".repeat(4)}`)
				.join("\n")
				.slice(0, chars);

		const render = (
			maxPromptTokens: number,
			contextFiles: { path: string; content: string; isGlobal: boolean }[],
			queryContext?: string,
		): string =>
			buildSystemPrompt({
				selectedTools: ["read"],
				toolSnippets: { read: "Read files" },
				contextFiles,
				skills: Array.from({ length: 30 }, (_, index) => makeSkill(index)),
				cwd: "/repo",
				contextBudget: { maxPromptTokens, queryContext },
			});

		it.each([
			["project", false, 3_050],
			["project", false, 20_000],
			["global", true, 6_000],
			["global", true, 40_000],
		])("sends a %s file in full while it fits (%s, %d chars)", (_scope, isGlobal, chars) => {
			const content = rules("house", chars);
			const prompt = render(140_000, [{ path: "/repo/AGENTS.md", content, isGlobal }], "rename this variable");

			expect(prompt).toContain(content);
			expect(prompt).not.toContain("truncated=true");
			expect(prompt).not.toContain("<pointer ");
			expect(prompt).not.toContain("<context_file_pointer");
		});

		it("shortens only the file that does not fit, and uses the room there is", () => {
			const small = rules("small", 4_000);
			const huge = rules("huge", 400_000);
			const prompt = render(60_000, [
				{ path: "/repo/AGENTS.md", content: small, isGlobal: false },
				{ path: "/repo/RULES.md", content: huge, isGlobal: false },
			]);

			expect(prompt).toContain(small);
			expect(prompt).toContain('<project_instructions path="/repo/RULES.md" truncated=true>');
			expect(prompt).toContain("- huge rule 0:");
			expect(prompt).toContain(huge.slice(-40));
			const shown = /RULES\.md" truncated=true>\n([\s\S]*?)\n<\/project_instructions>/.exec(prompt)?.[1] ?? "";
			// A fifth of the budget is what project files may use.
			expect(shown.length / 4).toBeGreaterThan(60_000 * 0.2 * 0.5);
			expect(shown.length / 4).toBeLessThan(60_000 * 0.2);
		});

		/** A budget that leaves this many tokens for resources. */
		const withRoomFor = (tokens: number): number =>
			Number(/<base_prompt_tokens>(\d+)</.exec(render(140_000, []))?.[1]) + tokens;

		it("falls back to a pointer when not even a short excerpt fits", () => {
			const file = { path: "/repo/AGENTS.md", content: rules("house", 40_000), isGlobal: false };
			const prompt = render(withRoomFor(300), [file]);
			expect(prompt).toContain('<context_file_pointer scope="project" path="/repo/AGENTS.md"');
			expect(prompt).not.toContain("<project_instructions");
		});

		it("ends on a budget that is not a number", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read"],
				toolSnippets: { read: "Read files" },
				contextFiles: [{ path: "/repo/AGENTS.md", content: rules("house", 40_000), isGlobal: false }],
				skills: [],
				cwd: "/repo",
				contextBudget: { maxPromptTokens: 6000, responseReserveTokens: Number.NaN },
			});
			expect(prompt).toContain("<reason>invalid_budget</reason>");
		});
	});
});
