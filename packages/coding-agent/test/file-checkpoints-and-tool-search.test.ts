import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "omk-agent-core";
import type { AssistantMessage, ToolResultMessage } from "omk-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTokenCounterForMode } from "../src/core/context-budget-token-counter.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { createFileCheckpointsExtension } from "../src/core/file-checkpoint-extension.ts";
import { FILE_CHECKPOINTS_ENV, FileCheckpointStore } from "../src/core/file-checkpoint-store.ts";
import { SessionTurnAdmission } from "../src/core/session-turn-admission.ts";
import { createSubagentLoopGuard } from "../src/core/subagent-loop-guard.ts";
import { mcpToolGroup } from "../src/core/tool-schema-budget.ts";
import {
	buildDeferredToolCatalog,
	DeferredToolActivator,
	searchDeferredTools,
	TOOL_SEARCH_ENV,
} from "../src/core/tool-search.ts";
import { createToolSearchToolDefinition } from "../src/core/tools/tool-search-tool.ts";

let dir: string;
let savedCheckpoints: string | undefined;
let savedToolSearch: string | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-unit4-"));
	savedCheckpoints = process.env[FILE_CHECKPOINTS_ENV];
	savedToolSearch = process.env[TOOL_SEARCH_ENV];
	delete process.env[FILE_CHECKPOINTS_ENV];
	delete process.env[TOOL_SEARCH_ENV];
});

afterEach(() => {
	if (savedCheckpoints === undefined) delete process.env[FILE_CHECKPOINTS_ENV];
	else process.env[FILE_CHECKPOINTS_ENV] = savedCheckpoints;
	if (savedToolSearch === undefined) delete process.env[TOOL_SEARCH_ENV];
	else process.env[TOOL_SEARCH_ENV] = savedToolSearch;
	rmSync(dir, { recursive: true, force: true });
});

describe("Unit 4A: FileCheckpointStore & /rewind extension", () => {
	it("captures multi-turn edits/creations, generates unified diff, rewinds losslessly, and supports undo via backup", () => {
		const aPath = join(dir, "a.ts");
		const bPath = join(dir, "b.ts");
		writeFileSync(aPath, "export const v = 1;\n");

		const store = new FileCheckpointStore(dir);
		// Turn 1: edit a.ts twice (before-image must stay v=1) and create b.ts.
		store.beginTurn("Update v and add b");
		expect(store.captureBeforeWrite(aPath)).toBe(true);
		writeFileSync(aPath, "export const v = 2;\n");
		expect(store.captureAfterWrite(aPath)).toBe(true);
		expect(store.captureBeforeWrite(aPath)).toBe(true);
		writeFileSync(aPath, "export const v = 3;\n");
		expect(store.captureAfterWrite(aPath)).toBe(true);

		expect(store.captureBeforeWrite(bPath)).toBe(true);
		writeFileSync(bPath, "export const added = true;\n");
		expect(store.captureAfterWrite(bPath)).toBe(true);

		const cp1 = store.commitTurn();
		expect(cp1).toBeDefined();
		expect(cp1?.changes).toHaveLength(2);

		// Turn 2: edit a.ts again to v=4.
		store.beginTurn("Bump v to 4");
		store.captureBeforeWrite(aPath);
		writeFileSync(aPath, "export const v = 4;\n");
		store.captureAfterWrite(aPath);
		const cp2 = store.commitTurn();
		expect(cp2).toBeDefined();

		const diffText = store.diff(cp1!.id);
		expect(diffText).toContain("-export const v = 1;");
		expect(diffText).toContain("+export const v = 3;");

		// Rewind to before cp1 -> restores a.ts to v=1, deletes b.ts, creates pre-rewind backup.
		const rewound = store.rewindTo(cp1!.id);
		expect(rewound.restored).toEqual(["a.ts"]);
		expect(rewound.deleted).toEqual(["b.ts"]);
		expect(rewound.skipped).toEqual([]);
		expect(rewound.backupCheckpointId).toBeDefined();
		expect(readFileSync(aPath, "utf-8")).toBe("export const v = 1;\n");
		expect(existsSync(bPath)).toBe(false);

		// Rewind to the backup checkpoint -> restores v=4 and recreates b.ts (redo).
		const redone = store.rewindTo(rewound.backupCheckpointId!);
		expect([...redone.restored].sort()).toEqual(["a.ts", "b.ts"]);
		expect(readFileSync(aPath, "utf-8")).toBe("export const v = 4;\n");
		expect(readFileSync(bPath, "utf-8")).toBe("export const added = true;\n");
	});

	it("blocks capturing files outside the workspace root or via escaping symlinks", () => {
		const outside = mkdtempSync(join(tmpdir(), "omk-outside-"));
		try {
			const secretPath = join(outside, "secret.txt");
			writeFileSync(secretPath, "outside");
			const escapeLink = join(dir, "escape.txt");
			symlinkSync(secretPath, escapeLink);
			const store = new FileCheckpointStore(dir);
			store.beginTurn("escape");
			expect(store.captureBeforeWrite(secretPath)).toBe(false);
			expect(store.captureBeforeWrite(escapeLink)).toBe(false);
			expect(store.commitTurn()).toBeUndefined();
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("extension is inert when OMK_FILE_CHECKPOINTS is unset and registers /rewind when set to 1", async () => {
		const bus = createEventBus();
		const runtime = createExtensionRuntime();
		const offExt = await loadExtensionFromFactory(
			createFileCheckpointsExtension({ env: {} }),
			dir,
			bus,
			runtime,
			"<test:checkpoints-off>",
		);
		expect(offExt.commands.size).toBe(0);
		expect(offExt.handlers.size).toBe(0);

		const onExt = await loadExtensionFromFactory(
			createFileCheckpointsExtension({ env: { [FILE_CHECKPOINTS_ENV]: "1" } }),
			dir,
			bus,
			createExtensionRuntime(),
			"<test:checkpoints-on>",
		);
		expect(onExt.commands.has("rewind")).toBe(true);
		expect(onExt.handlers.get("tool_call")?.length).toBe(1);
	});
});

describe("Unit 4B: On-demand tool_search & DeferredToolActivator", () => {
	function makeMcpTool(server: string, action: string, description: string, propName = "query"): AgentTool {
		return {
			name: `${server}__${action}`,
			label: `${server}__${action}`,
			description,
			parameters: Type.Object({ [propName]: Type.String({ description: "x".repeat(400) }) }),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
	}

	it("ranks deferred tools deterministically and activates groups on demand via tool_search", async () => {
		const tools: AgentTool[] = [
			makeMcpTool("github", "create_pull_request", "Create a new GitHub pull request", "title"),
			makeMcpTool("github", "list_issues", "List repository issues", "state"),
			makeMcpTool("postgres", "run_sql", "Execute a read-only SQL query against Postgres", "sql"),
			makeMcpTool("slack", "post_message", "Send a message to a Slack channel", "channel"),
		];
		const groupOf = (name: string) => (name.includes("__") ? mcpToolGroup(name) : undefined);
		const catalog = buildDeferredToolCatalog(tools, groupOf);
		const activator = new DeferredToolActivator();

		const toolDef = createToolSearchToolDefinition(async (query, limit) => {
			const matches = searchDeferredTools(catalog, query, limit);
			const activatedGroups = activator.activateGroups(matches.map((m) => m.group));
			return { matches, activatedGroups };
		});

		const result = await toolDef.execute(
			"ts-1",
			{ query: "postgres sql query", limit: 3 },
			undefined,
			undefined,
			{} as never,
		);
		const details = result.details as { matches: { name: string }[]; activatedGroups: string[] };
		expect(details.matches[0]?.name).toBe("postgres__run_sql");
		expect(details.activatedGroups).toEqual(["postgres"]);
		expect(activator.activeGroups().has("postgres")).toBe(true);
	});

	it("SessionTurnAdmission promotes tool_search-activated groups out of withheld set only when OMK_TOOL_SEARCH=1", () => {
		const heavyTools: AgentTool[] = [
			...Array.from({ length: 8 }, (_, i) => makeMcpTool("heavy_alpha", `op_${i}`, "Alpha bulk ops ".repeat(10))),
			...Array.from({ length: 8 }, (_, i) => makeMcpTool("heavy_beta", `op_${i}`, "Beta database sql ".repeat(10))),
		];
		const activator = new DeferredToolActivator();
		const notifications: string[] = [];
		const env: NodeJS.ProcessEnv = { [TOOL_SEARCH_ENV]: "1" };

		const admission = new SessionTurnAdmission({
			model: () =>
				({
					id: "test-model",
					provider: "anthropic",
					api: "anthropic-messages",
					contextWindow: 40_000,
					maxTokens: 4096,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					name: "test",
					baseUrl: "https://example.invalid",
				}) as never,
			state: () => ({ systemPrompt: "sys", messages: [], tools: heavyTools }),
			contextWindow: (_p, w) => w,
			compactionSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 18_500 }),
			latestCompactionTimestamp: () => undefined,
			toolGroup: (name) => (name.includes("__") ? mcpToolGroup(name) : undefined),
			compact: async () => {},
			notify: (msg) => notifications.push(msg),
			activatedToolGroups: () => activator.activeGroups(),
			env,
		});

		const counter = createTokenCounterForMode("fallback");
		void counter;
		// Before activation, tight budget (~1116 tokens) withholds both heavy groups.
		const before = admission.fitTools(heavyTools, []);
		expect(before.some((t) => t.name.startsWith("heavy_beta__"))).toBe(false);
		expect(notifications.some((n) => n.includes("tool_search"))).toBe(true);

		// Activate heavy_beta via DeferredToolActivator -> next fitTools pins heavy_beta.
		activator.activateGroups(["heavy_beta"]);
		const after = admission.fitTools(heavyTools, []);
		expect(after.some((t) => t.name.startsWith("heavy_beta__"))).toBe(true);
		expect(after.some((t) => t.name.startsWith("heavy_alpha__"))).toBe(false);
	});

	it("defers bulky MCP groups upfront on large-context models when OMK_TOOL_SEARCH=1 while keeping adaptorch pinned", () => {
		const largeContextTools: AgentTool[] = [
			...Array.from({ length: 4 }, (_, i) => makeMcpTool("adaptorch", `route_${i}`, "AdaptOrch topology router")),
			...Array.from({ length: 40 }, (_, i) => makeMcpTool("openseo", `op_${i}`, "SEO bulk tool ".repeat(60))),
			...Array.from({ length: 40 }, (_, i) => makeMcpTool("github", `op_${i}`, "GitHub repo tool ".repeat(60))),
		];
		const activator = new DeferredToolActivator();
		const env: NodeJS.ProcessEnv = { [TOOL_SEARCH_ENV]: "1" };

		const admission = new SessionTurnAdmission({
			model: () =>
				({
					id: "gpt-6.2-sol",
					provider: "openai-codex",
					api: "openai-codex-responses",
					contextWindow: 872_000,
					maxTokens: 128_000,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					name: "gpt-6.2-sol",
					baseUrl: "https://example.invalid",
				}) as never,
			state: () => ({ systemPrompt: "sys", messages: [], tools: largeContextTools }),
			contextWindow: (_p, w) => w,
			compactionSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
			latestCompactionTimestamp: () => undefined,
			toolGroup: (name) => (name.includes("__") ? mcpToolGroup(name) : undefined),
			compact: async () => {},
			notify: () => {},
			activatedToolGroups: () => activator.activeGroups(),
			env,
		});

		const initial = admission.fitTools(largeContextTools, []);
		expect(initial.some((t) => t.name.startsWith("adaptorch__"))).toBe(true);
		expect(initial.some((t) => t.name.startsWith("openseo__"))).toBe(false);
		expect(initial.some((t) => t.name.startsWith("github__"))).toBe(false);

		activator.activateGroups(["github"]);
		const afterActivate = admission.fitTools(largeContextTools, []);
		expect(afterActivate.some((t) => t.name.startsWith("adaptorch__"))).toBe(true);
		expect(afterActivate.some((t) => t.name.startsWith("github__"))).toBe(true);
		expect(afterActivate.some((t) => t.name.startsWith("openseo__"))).toBe(false);
	});
});

describe("Unit 4C: Subagent loop guard normalized error recurrence", () => {
	it("detects repeated same_error even when timestamps, /tmp paths, hex addresses, and line numbers vary", () => {
		const guard = createSubagentLoopGuard({ caps: { maxTurns: 20 } });
		const errors = [
			"[2026-12-07T08:00:01.100Z] Error at /tmp/run-1/app.ts:12:4 (0x10ab) exit 1",
			"[2026-12-07T08:00:05.250Z] Error at /tmp/run-2/app.ts:44:9 (0x20cd) exit 2",
			"[2026-12-07T08:00:09.900Z] Error at /tmp/run-3/app.ts:88:2 (0x30ef) exit 3",
		];

		let stop: ReturnType<typeof guard.observe>;
		for (let i = 0; i < errors.length; i++) {
			const callId = `c-${i}`;
			const assistant: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `run ${i}` } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1000 + i,
			};
			guard.observe(assistant);
			const toolRes: ToolResultMessage = {
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: errors[i] }],
				isError: true,
				timestamp: 1000 + i,
			};
			stop = guard.observe(toolRes);
		}
		expect(stop?.rule).toBe("same_error");
		expect(stop?.count).toBe(3);
	});
});
