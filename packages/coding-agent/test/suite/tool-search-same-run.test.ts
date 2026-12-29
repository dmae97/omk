import { fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("tool_search activation inside one run", () => {
	let harness: Harness | undefined;
	beforeEach(() => {
		vi.stubEnv("OMK_TOOL_SEARCH", "1");
		vi.stubEnv("OMK_CORE4_LAZY_SCHEMA", "1");
	});
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.unstubAllEnvs();
	});

	it("sends a found extension tool on the next turn, and resends an unchanged list otherwise", async () => {
		const sent: string[][] = [];
		const called: string[] = [];
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					for (const name of ["memory_search", "memory_add"]) {
						pi.registerTool({
							name,
							label: name,
							description: `${name} entries`,
							parameters: Type.Object({}),
							execute: async () => {
								called.push(name);
								return { content: [{ type: "text", text: "ok" }], details: {} };
							},
						});
					}
				},
			],
		});
		const step =
			(message: ReturnType<typeof fauxAssistantMessage>) => (context: { tools?: readonly { name: string }[] }) => {
				sent.push((context.tools ?? []).map((tool) => tool.name));
				return message;
			};
		harness.setResponses([
			step(
				fauxAssistantMessage(fauxToolCall("tool_search", { query: "memory_search", limit: 1 }), {
					stopReason: "toolUse",
				}),
			),
			step(fauxAssistantMessage(fauxToolCall("memory_search", {}), { stopReason: "toolUse" })),
			step(fauxAssistantMessage("done")),
		]);
		await harness.session.prompt("look it up");

		expect(called).toEqual(["memory_search"]);
		expect(sent).toHaveLength(3);
		expect(sent[0]).toContain("tool_search");
		expect(sent[0]).not.toContain("memory_search");
		expect(sent[1]).toContain("memory_search");
		expect(sent[1]).not.toContain("memory_add");
		expect(sent[2]).toEqual(sent[1]);
	});
});
