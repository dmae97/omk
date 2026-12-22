import { fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { createHarness, getUserTexts, type Harness } from "./suite/harness.ts";

const MARKERS = ['<model_preset id="probe">', "<frontier_harness>", "<model_harness>"];

function presetExtension(omk: ExtensionAPI): void {
	omk.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${MARKERS.join("\n")}` }));
}

/** Changes the session once a run has settled, then starts a follow-up run, which skips before_agent_start. */
const changeThenFollowUp = (change: (omk: ExtensionAPI) => unknown) => (omk: ExtensionAPI) => {
	let sent = false;
	omk.on("agent_settled", async () => {
		if (sent) return;
		sent = true;
		await change(omk);
		omk.sendUserMessage("Finish check", { deliverAs: "followUp" });
	});
};

describe("system prompt on extension follow-up runs", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each([
		// Mirrors MCP republishing its tools.
		["the active tools", (omk: ExtensionAPI) => omk.setActiveTools(omk.getActiveTools())],
		// Mirrors a quota or safety failover.
		["the model", (omk: ExtensionAPI) => omk.setModel(harnesses[0]!.getModel("second")!)],
	])("keeps the before_agent_start system prompt suffix after a change of %s", async (_name, change) => {
		const harness = await createHarness({
			models: [{ id: "first" }, { id: "second" }],
			extensionFactories: [presetExtension, changeThenFollowUp(change)],
		});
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
