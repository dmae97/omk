/** Core-4 (`OMK_CORE4_LAZY_SCHEMA=1`): MCP tools wait for `tool_search`; everything else is sent as shown. */
import { fileURLToPath } from "node:url";
import { type Context, fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRequiredToolSource } from "../../src/core/agent-session-turn-admission-host.ts";
import { isToolSearchEnabled } from "../../src/core/tool-search.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const FAKE_MCP_SERVER = fileURLToPath(new URL("../mcp/fake-server.mjs", import.meta.url));
const FLAGS = [
	"OMK_CORE4_LAZY_SCHEMA",
	"OMK_PARETO_HARNESS",
	"OMK_REQUIRED_TOOLS",
	"OMK_TOOL_MORPHING",
	"OMK_TOOL_SEARCH",
];

const deployProbe: ExtensionFactory = (omk) => {
	omk.registerTool({
		name: "deploy_probe",
		label: "Deploy probe",
		description: "Checks a deployment.",
		promptSnippet: "Check a deployment",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "deployed" }], details: {} }),
	});
};

let harness: Harness;
let requests: { prompt: string; tools: string[]; searchHint?: string }[];

/** Answers every request with the next reply and records what the provider received. */
async function open(...replies: ReturnType<typeof fauxAssistantMessage>[]): Promise<void> {
	harness = await createHarness({ extensionFactories: [deployProbe] });
	harness.setResponses(
		replies.map((reply) => (context: Context) => {
			requests.push({
				prompt: context.systemPrompt ?? "",
				tools: (context.tools ?? []).map((tool) => tool.name).sort(),
				searchHint: context.tools?.find((tool) => tool.name === "tool_search")?.description,
			});
			return reply;
		}),
	);
}

const attachMcp = (...names: string[]) =>
	harness.session.attachMcpServers({
		servers: names.map((name) => ({
			name,
			command: process.execPath,
			args: [FAKE_MCP_SERVER],
			env: { FAKE_MCP_MODE: "ok" },
			inheritEnv: false,
		})),
	});

const servers = (tools: readonly string[]) => [
	...new Set(tools.filter((name) => name.includes("__")).map((name) => name.split("__")[0])),
];

beforeEach(() => {
	requests = [];
	for (const flag of FLAGS) vi.stubEnv(flag, undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

it.each([
	[{}, false],
	[{ OMK_TOOL_SEARCH: "1" }, true],
	[{ OMK_CORE4_LAZY_SCHEMA: "1" }, true],
	[{ OMK_PARETO_HARNESS: "1" }, true],
	[{ OMK_CORE4_LAZY_SCHEMA: "1", OMK_TOOL_SEARCH: "0" }, false],
])("tool search with %j is on: %s", (env, expected) => {
	expect(isToolSearchEnabled(env)).toBe(expected);
});

describe("Core-4 lazy schema", () => {
	afterEach(() => harness.cleanup());

	it.each([
		["no flag", {}],
		["Core-4", { OMK_CORE4_LAZY_SCHEMA: "1" }],
		["tool morphing", { OMK_TOOL_MORPHING: "1" }],
		["the Pareto bundle", { OMK_PARETO_HARNESS: "1" }],
	])("sends the prompt the session shows, with %s", async (_name, env) => {
		for (const [flag, value] of Object.entries(env)) vi.stubEnv(flag, value);
		await open(fauxAssistantMessage("ok"));
		const shown = harness.session.systemPrompt;

		await harness.session.prompt("hello");

		expect(requests[0]?.prompt).toBe(shown);
		expect(shown).toContain("<runtime_trust_boundary>");
	});

	it("sends every tool that nothing could load later", async () => {
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
		await open(fauxAssistantMessage([fauxToolCall("deploy_probe", {})]), fauxAssistantMessage("done"));

		await harness.session.prompt("check the deployment");

		expect(requests[0]?.tools).toEqual([...harness.session.getActiveToolNames()].sort());
		expect(JSON.stringify(harness.session.messages)).toContain("deployed");
	});

	it("keeps MCP tools out until tool_search loads their server", async () => {
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
		await open(
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "alpha echo", limit: 1 })]),
			fauxAssistantMessage([fauxToolCall("alpha__echo", { message: "hi" })]),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("ok"),
		);
		await attachMcp("alpha", "beta");

		await harness.session.prompt("find the echo tool and use it");
		await harness.session.prompt("again");

		expect(requests[0]?.tools).toContain("tool_search");
		expect(requests[0]?.searchHint).toContain("Connected servers: alpha, beta.");
		expect(servers(requests[0]?.tools ?? [])).toEqual([]);
		// The reply that asked for the server can use it at once, and the server stays for later prompts.
		for (const request of requests.slice(1)) expect(servers(request.tools)).toEqual(["alpha"]);
		const echoed = harness.session.messages.find((it) => it.role === "toolResult" && it.toolName === "alpha__echo");
		expect(echoed).toMatchObject({ isError: false });
		expect(new Set(requests.map((request) => request.prompt)).size).toBe(1);
	});

	it("sends MCP tools when tool search is switched off", async () => {
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
		vi.stubEnv("OMK_TOOL_SEARCH", "0");
		await open(fauxAssistantMessage("ok"));
		await attachMcp("alpha");

		await harness.session.prompt("hello");

		expect(requests[0]?.tools).not.toContain("tool_search");
		expect(servers(requests[0]?.tools ?? [])).toEqual(["alpha"]);
	});

	it("never defers a tool the task contract requires", async () => {
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
		vi.stubEnv("OMK_REQUIRED_TOOLS", "1");
		await open(fauxAssistantMessage("ok"));
		await attachMcp("alpha", "beta");
		setRequiredToolSource(harness.session, () => ({
			taskSegmentId: "goal-1",
			tools: new Set(["beta__echo"]),
			source: "acceptance",
		}));

		await harness.session.prompt("hello");

		expect(servers(requests[0]?.tools ?? [])).toEqual(["beta"]);
	});
});
