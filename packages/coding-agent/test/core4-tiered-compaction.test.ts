import type { AgentTool } from "omk-agent-core";
import { describe, expect, it } from "vitest";
import {
	buildCore4InitialPromptPrefix,
	filterToolsForCore4Turn,
	INITIAL_PROMPT_BUDGET_TOKENS,
	isCore4LazySchemaEnabled,
} from "../src/core/core4-lazy-schema.ts";
import { assembleSessionSystemPrompt } from "../src/core/session-system-prompt.ts";

describe("Core-4 Lazy Schema", () => {
	it("keeps Core-4 initial prompt prefix strictly under 1,200 tokens and injects extra tools only in the dynamic tail", () => {
		expect(isCore4LazySchemaEnabled({})).toBe(false);
		expect(isCore4LazySchemaEnabled({ OMK_PARETO_HARNESS: "1" })).toBe(true);

		const deferredCatalog = [
			...Array.from({ length: 12 }, (_, i) => ({ name: `mcp_tool_${i}`, category: "mcp" as const, summary: "mcp" })),
			{ name: "subagent_run", category: "subagent" as const, summary: "subagent" },
			{ name: "book_to_skill", category: "book-to-skill" as const, summary: "book" },
			{ name: "pstack_plan", category: "pstack" as const, summary: "pstack" },
		];

		const initial = buildCore4InitialPromptPrefix({
			cwd: "/workspace/demo",
			editToolName: "apply_patch",
			deferredCatalog,
		});
		expect(initial.estimatedPrefixTokens).toBeLessThanOrEqual(INITIAL_PROMPT_BUDGET_TOKENS);
		expect(initial.prompt).toContain("apply_patch");
		expect(initial.deferredIndexLine).toContain("mcp(12)");
		expect(initial.deferredIndexLine).toContain("pstack(1)");

		const withTail = buildCore4InitialPromptPrefix({
			cwd: "/workspace/demo",
			editToolName: "apply_patch",
			deferredCatalog,
			activeTailSchemas: ['tool "mcp_tool_0": fetch remote schema'],
		});
		expect(withTail.cacheBoundary).toBe(initial.cacheBoundary);
		expect(withTail.prompt.slice(0, withTail.cacheBoundary)).toBe(initial.prompt);
		expect(withTail.prompt).toContain("<dynamic_tool_tail>");

		const tools = [
			{ name: "read" },
			{ name: "edit" },
			{ name: "apply_patch" },
			{ name: "write" },
			{ name: "bash" },
			{ name: "tool_search" },
			{ name: "mcp_tool_0" },
			{ name: "mcp_tool_1" },
		] as unknown as AgentTool[];

		expect(filterToolsForCore4Turn(tools, new Set(), "apply_patch").map((t) => t.name)).toEqual([
			"read",
			"apply_patch",
			"write",
			"bash",
			"tool_search",
		]);
		expect(filterToolsForCore4Turn(tools, new Set(["mcp_tool_0"]), "apply_patch").map((t) => t.name)).toContain(
			"mcp_tool_0",
		);
	});

	it("preserves AGENTS.md in Core-4 tail", () => {
		const assembled = assembleSessionSystemPrompt({
			cwd: "/workspace/demo",
			toolNames: ["read", "bash", "edit", "write"],
			hasTool: () => true,
			toolPromptSnippets: new Map(),
			toolPromptGuidelines: new Map(),
			skills: [],
			contextFiles: [{ path: "/workspace/demo/AGENTS.md", content: "INVARIANT_RULE_FROM_AGENTS_MD" }],
			model: { provider: "openai-codex", id: "gpt-5.3-codex" },
			env: { OMK_CORE4_LAZY_SCHEMA: "1" },
		});
		expect(assembled.prompt).toContain("INVARIANT_RULE_FROM_AGENTS_MD");
	});
});
