import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ToolCall,
	type ToolResultMessage,
} from "omk-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type AgentTool, inspectTranscriptIntegrity } from "../src/index.ts";
import { model } from "./provider-request-fixtures.ts";

/** Streams one reply the way a provider does: `start`, one partial per call, then `done`. */
function reply(content: AssistantMessage["content"]) {
	const stream = createAssistantMessageEventStream();
	const hasCalls = content.some((block) => block.type === "toolCall");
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
		stopReason: hasCalls ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		const partial: AssistantMessage = { ...message, content: [] };
		stream.push({ type: "start", partial: { ...partial } });
		for (const [contentIndex, block] of content.entries()) {
			partial.content = [...partial.content, block];
			if (block.type === "toolCall") stream.push({ type: "toolcall_start", contentIndex, partial: { ...partial } });
		}
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
	});
	return stream;
}

const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "probe", arguments: {} });

function scripted(replies: AssistantMessage["content"][]) {
	const executed: string[] = [];
	const probe: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "probe",
		parameters: Type.Object({}),
		execute: async (toolCallId) => {
			executed.push(toolCallId);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
	let next = 0;
	const agent = new Agent({
		initialState: { model, tools: [probe] },
		streamFn: () => reply(replies[next++] ?? [{ type: "text", text: "out of replies" }]),
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => {
		events.push(event);
	});
	const callIds = () =>
		agent.state.messages.flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);
	return { agent, executed, events, callIds };
}

describe("tool call ids from servers that reuse or omit them", () => {
	it.each([
		["numbers calls per reply", "call_0"],
		["omits ids", ""],
	])("keeps the session usable when the server %s", async (_label, id) => {
		const { agent, executed, events, callIds } = scripted([
			[call(id)],
			[{ type: "text", text: "first done" }],
			[call(id)],
			[{ type: "text", text: "second done" }],
			[{ type: "text", text: "third done" }],
		]);

		await agent.prompt("first");
		await agent.prompt("second");
		await agent.prompt("third");

		expect(agent.state.errorMessage).toBeUndefined();
		expect(executed).toHaveLength(2);
		const ids = callIds();
		expect(new Set(ids).size).toBe(2);
		expect(ids.every((value) => value.length > 0)).toBe(true);
		expect(inspectTranscriptIntegrity(agent.state.messages).issues).toEqual([]);
		// Every update a UI sees uses the id the tool runs and reports under.
		const streamed = events.flatMap((event) =>
			event.type === "message_update" && event.message.role === "assistant"
				? event.message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);
		expect(streamed).toEqual(executed);
		const results = agent.state.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		expect(results.map((result) => result.toolCallId)).toEqual(executed);
	});

	it("gives each of several unnamed calls in one reply its own id", async () => {
		const { agent, executed, callIds } = scripted([[call(""), call("")], [{ type: "text", text: "done" }]]);

		await agent.prompt("go");

		expect(executed).toHaveLength(2);
		expect(new Set(executed).size).toBe(2);
		expect(callIds()).toEqual(executed);
	});

	it("runs nothing from a reply that repeats one id, says why, and stays usable", async () => {
		const { agent, executed } = scripted([[call("same"), call("same")], [{ type: "text", text: "recovered" }]]);

		await agent.prompt("go");

		expect(executed).toEqual([]);
		expect(agent.state.errorMessage).toContain("same tool call id");
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(inspectTranscriptIntegrity(agent.state.messages).issues).toEqual([]);
		await agent.prompt("again");
		expect(agent.state.errorMessage).toBeUndefined();
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});
