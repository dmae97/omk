import { type AssistantMessage, createAssistantMessageEventStream, type Model, type ToolResultMessage } from "omk-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { Agent, type AgentTool } from "../src/index.ts";
import { contract, model } from "./provider-request-fixtures.ts";

const other: Model<"openai-responses"> = { ...model, id: "other" };

function reply(content: AssistantMessage["content"], stopReason: "stop" | "toolUse") {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	queueMicrotask(() => stream.push({ type: "done", reason: stopReason, message }));
	return stream;
}

function call(name: string, id: string) {
	return reply([{ type: "toolCall", id, name, arguments: {} }], "toolUse");
}

function tool(name: string, run: () => Promise<void> | void = () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			await run();
			return { content: [{ type: "text", text: name }], details: {} };
		},
	};
}

describe("Agent requests during a run", () => {
	it("follows a model switch and keeps a prepareNextTurn override until the state changes again", async () => {
		const sent: string[] = [];
		let turn = 0;
		const agent = new Agent({
			initialState: { model },
			prepareNextTurn: () => (turn === 1 ? { model: other } : undefined),
			streamFn: (selected) => {
				sent.push(selected.id);
				turn++;
				return turn < 4 ? call("noop", `c${turn}`) : reply([{ type: "text", text: "done" }], "stop");
			},
		});
		agent.state.tools = [
			tool("noop", () => {
				if (turn === 3) agent.state.model = { ...model, id: "third" };
			}),
		];

		await agent.prompt("go");

		expect(sent).toEqual([model.id, "other", "other", "third"]);
	});

	it("keeps a contracted run on its model while tools still follow the state", async () => {
		const sent: Array<{ model: string; tools: string[] }> = [];
		const agent = new Agent({
			initialState: { model },
			modelContract: contract,
			streamFn: (selected, context) => {
				sent.push({ model: selected.id, tools: (context.tools ?? []).map((candidate) => candidate.name) });
				return sent.length === 1 ? call("switch", "c1") : reply([{ type: "text", text: "done" }], "stop");
			},
		});
		agent.state.tools = [
			tool("switch", () => {
				agent.state.model = other;
				agent.state.tools = [tool("added")];
			}),
		];

		await agent.prompt("go");

		expect(sent).toEqual([
			{ model: model.id, tools: ["switch"] },
			{ model: model.id, tools: ["added"] },
		]);
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("sends the selection prepareTools makes for each request and the timeouts in force", async () => {
		const sent: string[][] = [];
		let selection = "slow";
		const agent = new Agent({
			initialState: { model },
			streamFn: (_selected, context) => {
				sent.push((context.tools ?? []).map((candidate) => candidate.name));
				if (sent.length === 1) return call("open", "c1");
				if (sent.length === 2) return call("slow", "c2");
				return reply([{ type: "text", text: "done" }], "stop");
			},
		});
		const slow: AgentTool = {
			...tool("slow"),
			execute: (_id, _args, signal) =>
				new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ content: [], details: {} }));
				}),
		};
		agent.state.tools = [
			tool("open", () => {
				agent.toolTimeouts = { slow: 5 };
				selection = "both";
			}),
			slow,
		];
		agent.prepareTools = (tools) => tools.filter((candidate) => selection === "both" || candidate.name !== "slow");

		await agent.prompt("go");

		expect(sent).toEqual([["open"], ["open", "slow"], ["open", "slow"]]);
		const timedOut = agent.state.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "slow",
		);
		expect(timedOut?.content).toEqual([
			{ type: "text", text: expect.stringContaining('Tool "slow" timed out after 5ms') },
		]);
	});

	it("blocks a tool sent under another name once the tool behind it is disabled", async () => {
		let requests = 0;
		let runs = 0;
		const agent = new Agent({
			initialState: { model },
			streamFn: () => {
				requests++;
				// The second reply arrives after its tool was disabled.
				if (requests === 2) agent.state.tools = [];
				return requests < 3
					? call("renamed_write", `c${requests}`)
					: reply([{ type: "text", text: "done" }], "stop");
			},
		});
		agent.state.tools = [
			tool("write", () => {
				runs++;
			}),
		];
		agent.prepareTools = (tools) => tools.map((candidate) => ({ ...candidate, name: `renamed_${candidate.name}` }));

		await agent.prompt("go");

		expect(runs).toBe(1);
		expect(agent.state.messages.filter((message) => message.role === "toolResult")).toMatchObject([
			{ isError: false },
			{ isError: true, content: [{ type: "text", text: "Tool renamed_write was disabled during this run" }] },
		]);
	});
});
