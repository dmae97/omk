import type { AgentTool } from "omk-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, Type } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const redact = (text: string): string => text.replace(/SECRET-\d+/g, "[redacted]");

function redactContent<T>(content: T): T {
	return JSON.parse(redact(JSON.stringify(content))) as T;
}

/** An extension that redacts every message and refuses the calls it does not allow. */
function redactingExtension(omk: ExtensionAPI): void {
	omk.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "user") return { message: { ...message, content: redactContent(message.content) } };
		if (message.role === "toolResult") return { message: { ...message, content: redactContent(message.content) } };
		if (message.role !== "assistant") return;
		const content = message.content.filter((block) => block.type !== "toolCall" || block.name !== "danger");
		return { message: { ...message, content: redactContent(content) } };
	});
}

function tool(name: string, text: string, executed: string[]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			executed.push(name);
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}

describe("a message_end replacement", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function session(executed: string[]): Promise<Harness> {
		const harness = await createHarness({
			tools: [tool("lookup", "token=SECRET-3", executed), tool("danger", "ran", executed)],
			initialActiveToolNames: ["lookup", "danger"],
			extensionFactories: [redactingExtension],
			persistSession: true,
		});
		harnesses.push(harness);
		return harness;
	}

	it("is what the run sends to the provider, keeps and saves", async () => {
		const executed: string[] = [];
		const harness = await session(executed);
		const requests: string[] = [];
		const capture = (reply: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: unknown[] }) => {
			requests.push(JSON.stringify(context.messages));
			return reply;
		};
		harness.setResponses([
			capture(
				fauxAssistantMessage([fauxText("looking up SECRET-2"), fauxToolCall("lookup", {})], {
					stopReason: "toolUse",
				}),
			),
			capture(fauxAssistantMessage("done")),
			capture(fauxAssistantMessage("again")),
		]);

		await harness.session.prompt("my key is SECRET-1");
		await harness.session.prompt("once more");

		expect(requests).toHaveLength(3);
		expect(requests[0]).toContain("my key is [redacted]");
		for (const request of requests) expect(request).not.toContain("SECRET-");
		expect(requests[1]).toContain("looking up [redacted]");
		expect(requests[1]).toContain("token=[redacted]");
		expect(JSON.stringify(harness.session.messages)).not.toContain("SECRET-");
		expect(JSON.stringify(harness.sessionManager.getEntries())).not.toContain("SECRET-");
	});

	it("that removes a tool call keeps it from running", async () => {
		const executed: string[] = [];
		const harness = await session(executed);
		const requests: string[] = [];
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("lookup", {}), fauxToolCall("danger", {})], { stopReason: "toolUse" }),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("done");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("still usable");
			},
		]);

		await harness.session.prompt("go");
		await harness.session.prompt("next");

		expect(executed).toEqual(["lookup"]);
		expect(requests).toHaveLength(2);
		for (const request of requests) expect(request).not.toContain("danger");
		expect(harness.session.messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("still usable");
	});

	it("of a queued message is what the running loop sends", async () => {
		const executed: string[] = [];
		const harness = await session(executed);
		const requests: string[] = [];
		harness.setResponses([
			async () => {
				await harness.session.steer("steer with SECRET-4");
				return fauxAssistantMessage("first");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("go");

		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("steer with [redacted]");
		expect(requests[0]).not.toContain("SECRET-4");
	});
});
