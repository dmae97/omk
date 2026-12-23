import type { AgentTool } from "omk-agent-core";
import type { Context, FauxResponseStep } from "omk-ai";
import { fauxAssistantMessage, fauxToolCall, Type } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

interface SentRequest {
	readonly model: string;
	readonly reasoning: string;
	readonly systemPrompt: string;
	readonly tools: string[];
	readonly messages: string;
}

const toolUse = (name: string) => fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });

describe("changes made while a prompt is running", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	function record(requests: SentRequest[], reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep {
		return (context: Context, options, _state, model) => {
			requests.push({
				model: model.id,
				reasoning: (options as { reasoning?: string } | undefined)?.reasoning ?? "off",
				systemPrompt: context.systemPrompt ?? "",
				tools: (context.tools ?? []).map((tool) => tool.name),
				messages: JSON.stringify(context.messages),
			});
			return reply;
		};
	}

	/** Tools that log their runs; `during` maps a tool name to what happens while it runs. */
	async function session(
		options: HarnessOptions,
		during: Record<string, () => Promise<void> | void> = {},
	): Promise<{ harness: Harness; executed: string[] }> {
		const executed: string[] = [];
		const tools: AgentTool[] = ["switcher", "removed", "added"].map((name) => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			execute: async () => {
				executed.push(name);
				await during[name]?.();
				return { content: [{ type: "text", text: `${name} ran` }], details: {} };
			},
		}));
		const harness = await createHarness({
			tools,
			initialActiveToolNames: ["switcher", "removed"],
			...options,
		});
		harnesses.push(harness);
		return { harness, executed };
	}

	it("sends the next request with the chosen model and thinking level", async () => {
		const { harness } = await session(
			{
				models: [
					{ id: "model-a", reasoning: true },
					{ id: "model-b", reasoning: true },
				],
			},
			{
				switcher: async () => {
					const next = harness.getModel("model-b");
					if (next) await harness.session.setModel(next);
					harness.session.setThinkingLevel("high");
				},
			},
		);
		const requests: SentRequest[] = [];
		harness.setResponses([
			record(requests, toolUse("switcher")),
			record(requests, toolUse("removed")),
			record(requests, fauxAssistantMessage("done")),
		]);

		await harness.session.prompt("go");

		expect(requests.map((request) => `${request.model}/${request.reasoning}`)).toEqual([
			"model-a/off",
			"model-b/high",
			"model-b/high",
		]);
	});

	it("offers the current tool set and runs no tool that was disabled", async () => {
		const { harness, executed } = await session(
			{},
			{ switcher: () => harness.session.setActiveToolsByName(["switcher", "added"]) },
		);
		const requests: SentRequest[] = [];
		harness.setResponses([
			record(requests, toolUse("switcher")),
			record(
				requests,
				fauxAssistantMessage([fauxToolCall("removed", {}), fauxToolCall("added", {})], { stopReason: "toolUse" }),
			),
			record(requests, fauxAssistantMessage("done")),
		]);

		await harness.session.prompt("go");

		expect(requests.map((request) => request.tools)).toEqual([
			["switcher", "removed"],
			["switcher", "added"],
			["switcher", "added"],
		]);
		expect(executed).toEqual(["switcher", "added"]);
		expect(requests[1]?.systemPrompt).toBe(harness.session.systemPrompt);
	});

	it("does not run a tool that was disabled while the reply was being produced", async () => {
		const { harness, executed } = await session({});
		harness.setResponses([
			async () => {
				harness.session.setActiveToolsByName(["switcher"]);
				return toolUse("removed");
			},
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(executed).toEqual([]);
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result).toMatchObject({ isError: true });
		expect(getMessageText(result)).toContain("disabled");
	});

	it("repeats the previous request's bytes when nothing changed", async () => {
		const replaced = (omk: ExtensionAPI) => {
			omk.on("before_agent_start", () => ({ systemPrompt: "Prompt for this run only." }));
		};
		const { harness } = await session(
			{ extensionFactories: [replaced] },
			{ switcher: () => harness.session.setActiveToolsByName(harness.session.getActiveToolNames()) },
		);
		const requests: SentRequest[] = [];
		harness.setResponses([
			record(requests, toolUse("switcher")),
			record(requests, toolUse("removed")),
			record(requests, fauxAssistantMessage("done")),
		]);

		await harness.session.prompt("go");

		const [first, second, third] = requests;
		for (const request of [second, third]) {
			expect(request?.systemPrompt).toBe("Prompt for this run only.");
			expect(request?.tools).toEqual(first?.tools);
			expect(request?.messages.startsWith(first?.messages.slice(0, -1) ?? "-")).toBe(true);
		}
	});

	it("keeps an extension's system prompt addition across a model switch", async () => {
		const appended = (omk: ExtensionAPI) => {
			omk.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nRUN-OVERLAY` }));
		};
		const { harness } = await session(
			{ models: [{ id: "model-a" }, { id: "model-b" }], extensionFactories: [appended] },
			{
				switcher: async () => {
					const next = harness.getModel("model-b");
					if (next) await harness.session.setModel(next);
				},
			},
		);
		const requests: SentRequest[] = [];
		harness.setResponses([record(requests, toolUse("switcher")), record(requests, fauxAssistantMessage("done"))]);

		await harness.session.prompt("go");

		expect(requests.map((request) => [request.model, request.systemPrompt.endsWith("\nRUN-OVERLAY")])).toEqual([
			["model-a", true],
			["model-b", true],
		]);
	});
});
