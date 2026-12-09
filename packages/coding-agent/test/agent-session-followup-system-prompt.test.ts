import { fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { createHarness, getUserTexts, type Harness } from "./suite/harness.ts";

const MARKERS = ['<model_preset id="probe">', "<frontier_harness>", "<model_harness>"];

function presetExtension(omk: ExtensionAPI): void {
	omk.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${MARKERS.join("\n")}` }));
}

// Mirrors MCP or tool_search changing active tools mid-run before a follow-up skips before_agent_start.
function toolChangeThenFollowUpExtension(omk: ExtensionAPI): void {
	let sent = false;
	omk.on("agent_settled", () => {
		if (sent) return;
		sent = true;
		omk.setActiveTools(omk.getActiveTools());
		omk.sendUserMessage("Finish check", { deliverAs: "followUp" });
	});
}

describe("system prompt on extension follow-up runs", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps the before_agent_start system prompt suffix after setActiveToolsByName mid-run", async () => {
		const harness = await createHarness({ extensionFactories: [presetExtension, toolChangeThenFollowUpExtension] });
		harnesses.push(harness);
		const systemPrompts: string[] = [];
		const record = (text: string) => (context: { systemPrompt?: string }) => {
			systemPrompts.push(context.systemPrompt ?? "");
			return fauxAssistantMessage(text);
		};
		harness.setResponses([record("first"), record("second")]);

		await harness.session.prompt("go");
		await vi.waitFor(
			async () => {
				await harness.session.agent.waitForIdle();
				expect(harness.session.isStreaming).toBe(false);
				expect(harness.getPendingResponseCount()).toBe(0);
			},
			{ timeout: 10_000, interval: 50 },
		);

		expect(getUserTexts(harness)).toEqual(["go", "Finish check"]);
		for (const marker of MARKERS) {
			expect(systemPrompts.map((prompt) => prompt.includes(marker))).toEqual([true, true]);
		}
	});
});
