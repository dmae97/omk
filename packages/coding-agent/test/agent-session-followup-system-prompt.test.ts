import { fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import type { ResourceLoader } from "../src/index.ts";
import { createHarness, getUserTexts, type Harness } from "./suite/harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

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
		vi.unstubAllEnvs();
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

	it("keeps the first prompt's skill choice in a turn that a custom message starts", async () => {
		vi.stubEnv("OMK_CONTEXT_GOVERNOR", "1");
		const skills = Array.from({ length: 40 }, (_, index) => ({
			name: `skill-${index}`,
			description: index === 39 ? "framework cache audit specialist" : `generic skill ${index}`,
			filePath: `/skills/skill-${index}/SKILL.md`,
			baseDir: `/skills/skill-${index}`,
			sourceInfo: {
				source: "test",
				scope: "project" as const,
				origin: "top-level" as const,
				path: `/skills/skill-${index}`,
			},
			disableModelInvocation: false,
		}));
		const resourceLoader: ResourceLoader = {
			...createTestResourceLoader(),
			getSkills: () => ({ skills, diagnostics: [] }),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		const systemPrompts: string[] = [];
		const record = (context: { systemPrompt?: string }) => {
			systemPrompts.push(context.systemPrompt ?? "");
			return fauxAssistantMessage("ok");
		};
		harness.setResponses([record, record, record]);

		await harness.session.prompt("framework cache audit", { activeSkillNames: ["skill-7"] });
		await harness.session.sendCustomMessage(
			{ customType: "subagent-report", content: "The subagent is done.", display: false },
			{ triggerTurn: true },
		);
		await harness.session.prompt("thanks, go on", { activeSkillNames: ["skill-7"] });

		expect(systemPrompts[0]).toContain("<name>skill-39</name>");
		expect(systemPrompts[0]).toContain("<active_skills");
		expect(systemPrompts[1]).toBe(systemPrompts[0]);
		expect(systemPrompts[2]).toBe(systemPrompts[0]);
	});

	it("activates a tool once when a caller names it twice", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.setActiveToolsByName(["read", "bash", "read"]);
		expect(harness.session.getActiveToolNames()).toEqual(["read", "bash"]);
	});
});
