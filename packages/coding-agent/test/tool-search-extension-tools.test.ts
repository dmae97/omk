import type { AgentTool } from "omk-agent-core";
import { Type } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionTurnAdmission, type SessionTurnAdmissionHost } from "../src/core/session-turn-admission.ts";
import { DeferredToolActivator } from "../src/core/tool-search.ts";
import { createSessionToolSearchTools } from "../src/core/tools/tool-search-tool.ts";

function tool(name: string, description: string): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
	};
}

const tools = [
	tool("read", "Read a file"),
	tool("bash", "Run a command"),
	tool("edit", "Edit a file"),
	tool("write", "Write a file"),
	tool("tool_search", "Search withheld tools"),
	tool("memory_search", "Search the extended memory store"),
	tool("memory_add", "Add a memory entry"),
	tool("github__list_issues", "List repository issues"),
];
const mcpNames = new Set(["github__list_issues"]);

function setup(mcp: ReadonlySet<string>) {
	const activator = new DeferredToolActivator();
	const [search] = createSessionToolSearchTools(mcp, [], () => tools, activator);
	const host: SessionTurnAdmissionHost = {
		model: () => ({ provider: "anthropic", id: "claude-opus", contextWindow: 1_000_000, maxTokens: 8_000 }) as never,
		state: () => ({ systemPrompt: "system", messages: [], tools }),
		contextWindow: (_pending, window) => window,
		compactionSettings: () => ({ enabled: false, reserveTokens: 1_000, keepRecentTokens: 1_000 }),
		latestCompactionTimestamp: () => undefined,
		toolGroup: (name) => (mcp.has(name) ? name.split("__")[0] : undefined),
		activatedToolGroups: () => activator.activeGroups(),
		compact: async () => {},
		notify: () => {},
	};
	const admission = new SessionTurnAdmission(host);
	return {
		sent: () => admission.fitTools(tools, []).map((entry) => entry.name),
		search: async (query: string) => {
			const result = await search.definition.execute("id", { query, limit: 1 }, undefined, undefined, {} as never);
			return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		},
	};
}

describe("tool_search reaches extension tools hidden by the core-4 schema", () => {
	beforeEach(() => {
		vi.stubEnv("OMK_TOOL_SEARCH", "1");
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
	});
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		["with an MCP server", mcpNames],
		["without any MCP server", new Set<string>()],
	])("finds a hidden tool and sends only that one next turn, %s", async (_name, mcp) => {
		const session = setup(mcp);
		expect(session.sent()).not.toContain("memory_search");
		expect(await session.search("memory_search")).toContain("memory_search");
		expect(session.sent()).toContain("memory_search");
		expect(session.sent()).not.toContain("memory_add");
	});

	it("never lists tools that are already sent", async () => {
		expect(await setup(mcpNames).search("bash")).toContain("No matching");
	});

	it("does not offer extension tools when the core-4 schema is off, because they are all sent", async () => {
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "0");
		expect(await setup(mcpNames).search("memory_search")).toContain("No matching");
		expect(createSessionToolSearchTools(new Set(), [], () => tools, new DeferredToolActivator())).toEqual([]);
	});
});
