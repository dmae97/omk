import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "omk-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyTieredObservationCompaction,
	isTieredCompactionEnabled,
} from "../src/core/compaction/tiered-observation-compaction.ts";
import {
	buildCore4InitialPromptPrefix,
	filterToolsForCore4Turn,
	INITIAL_PROMPT_BUDGET_TOKENS,
	isCore4LazySchemaEnabled,
} from "../src/core/core4-lazy-schema.ts";
import { assembleSessionSystemPrompt } from "../src/core/session-system-prompt.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

describe("Core-4 Lazy Schema and 4-Tier Typed Observation Compaction", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-obs-test-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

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

	it("applies 4-tier deterministic memory compaction across TIER_0..TIER_3 without uniform summarization", () => {
		expect(isTieredCompactionEnabled({})).toBe(false);
		expect(isTieredCompactionEnabled({ OMK_TIERED_COMPACTION: "1" })).toBe(true);

		const obsDir = makeDir();
		const bigFile = Array.from({ length: 80 }, (_, i) => `export const line${i} = ${i};`).join("\n");
		const bigStdout = Array.from(
			{ length: 120 },
			(_, i) => `build step ${i}: compiling module_${i}.ts ${"=".repeat(30)}`,
		).join("\n");
		const bigError = [
			"FAIL test/app.test.ts",
			"AssertionError: expected 1 to equal 2",
			"  at run (src/app.ts:12:4)",
			...Array.from({ length: 120 }, (_, i) => `stack frame noise ${i} ${"z".repeat(40)}`),
		].join("\n");

		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "/goal fix auth with --lock-tests and AGENTS.md" }],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: bigFile }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bash",
				content: [{ type: "text", text: bigError }],
				isError: true,
				timestamp: 5,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c3", name: "edit", arguments: { path: "src/app.ts" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 6,
			},
			{
				role: "toolResult",
				toolCallId: "c3",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 7,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c4", name: "bash", arguments: { command: "npm test" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 8,
			},
			{
				role: "toolResult",
				toolCallId: "c4",
				toolName: "bash",
				content: [{ type: "text", text: bigStdout }],
				isError: false,
				timestamp: 9,
			},
		];

		const compacted = applyTieredObservationCompaction(messages, { obsDir });
		expect(compacted.stats.pinnedInvariants).toBe(1);
		expect(compacted.stats.foldedSupersededReads).toBe(1);
		expect(compacted.stats.tombstonedFailures).toBe(1);
		expect(compacted.stats.spilledBulkOutputs).toBe(1);
		expect(compacted.stats.savedBytes).toBeGreaterThan(5_000);

		const readText = (compacted.messages[2] as { content: { text: string }[] }).content[0].text;
		expect(readText).toContain("[Superseded by turn #3 edit: src/app.ts]");

		const errText = (compacted.messages[4] as { content: { text: string }[] }).content[0].text;
		expect(errText).toContain("[TIER_1_RESOLVED:");

		const bulkText = (compacted.messages[8] as { content: { text: string }[] }).content[0].text;
		expect(bulkText).toContain("[TIER_3_BULK_STDOUT:");
		expect(bulkText).toContain("build step 0:");
		expect(bulkText).toContain("build step 119:");
	});

	it("integrates TIER_3_BULK_STDOUT spilling directly in OutputAccumulator with 0600 file permissions", () => {
		const obsDir = makeDir();
		const acc = new OutputAccumulator({ tier3BulkSpill: true, tier3ObsDir: obsDir });
		const bulk = Array.from({ length: 100 }, (_, i) => `log line ${i}: ${"a".repeat(50)}`).join("\n");
		acc.append(Buffer.from(bulk, "utf8"));
		acc.finish();

		const snap = acc.snapshot();
		expect(snap.fullOutputPath).toBeDefined();
		expect(existsSync(snap.fullOutputPath!)).toBe(true);
		expect(readFileSync(snap.fullOutputPath!, "utf8")).toBe(bulk);
		expect(statSync(snap.fullOutputPath!).mode & 0o777).toBe(0o600);
		expect(snap.content).toContain("log line 0:");
		expect(snap.content).toContain("log line 99:");
		expect(snap.content).toContain("TIER_3_BULK_STDOUT");
	});

	it("preserves AGENTS.md in Core-4 tail, keeps non-overlapping read slices, and ignores unrelated bash passes for TIER_1 tombstoning", () => {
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

		const assistantBase = {
			role: "assistant" as const,
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-6",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse" as const,
		};
		const messages: AgentMessage[] = [
			{
				...assistantBase,
				content: [
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/a.ts", offset: 1, limit: 50 } },
				],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "r1",
				toolName: "read",
				content: [{ type: "text", text: "slice-one-body\n".repeat(20) }],
				isError: false,
				timestamp: 2,
			},
			{
				...assistantBase,
				content: [
					{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/a.ts", offset: 51, limit: 50 } },
				],
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "r2",
				toolName: "read",
				content: [{ type: "text", text: "slice-two-body\n".repeat(20) }],
				isError: false,
				timestamp: 4,
			},
			{
				...assistantBase,
				content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }],
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				content: [{ type: "text", text: "AssertionError: still failing\n  at x (src/a.ts:2:1)" }],
				isError: true,
				timestamp: 6,
			},
			{
				...assistantBase,
				content: [{ type: "toolCall", id: "ls1", name: "bash", arguments: { command: "ls -la" } }],
				timestamp: 7,
			},
			{
				role: "toolResult",
				toolCallId: "ls1",
				toolName: "bash",
				content: [{ type: "text", text: "src/\ntest/\n" }],
				isError: false,
				timestamp: 8,
			},
		];

		const compacted = applyTieredObservationCompaction(messages);
		expect(compacted.stats.foldedSupersededReads).toBe(0);
		expect(compacted.stats.tombstonedFailures).toBe(0);
		const testErr = (compacted.messages[5] as { content: { text: string }[] }).content[0].text;
		expect(testErr).toContain("AssertionError: still failing");
	});
});
