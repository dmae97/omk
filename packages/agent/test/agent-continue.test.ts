import { type AssistantMessage, type Context, createAssistantMessageEventStream, type Message } from "omk-ai";
import { describe, expect, it } from "vitest";
import { Agent } from "../src/index.ts";
import { model } from "./provider-request-fixtures.ts";

const reply = (text: string, stopReason: "stop" | "length"): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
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
});

const textOf = (message: Message | undefined): string => {
	if (message?.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
};

describe("Agent.continue() from an assistant reply", () => {
	it.each(["stop", "length"] as const)(
		"ends the request on a user turn with text after a %s reply",
		async (stopReason) => {
			const requests: Context[] = [];
			const agent = new Agent({
				initialState: { model },
				streamFn: (_model, context) => {
					requests.push(context);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: reply("Part two", "stop") }));
					return stream;
				},
			});
			agent.state.messages = [
				{ role: "user", content: "write the report", timestamp: Date.now() },
				reply("Part one of the report", stopReason),
			];

			await agent.continue();

			const last = requests[0]?.messages.at(-1);
			expect(last?.role).toBe("user");
			// Providers drop a blank text block, which would leave the request ending on the assistant turn.
			expect(textOf(last).trim()).not.toBe("");
		},
	);
});
