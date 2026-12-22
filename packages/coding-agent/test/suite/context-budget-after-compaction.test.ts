import { fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

describe("a governed session after a compaction", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("answers although the kept turn once filled the window and a context handler copies messages", async () => {
		const sessionManager = SessionManager.inMemory();
		const kept = sessionManager.appendMessage(userMsg("before"));
		const full = assistantMsg("kept answer");
		sessionManager.appendMessage({
			...full,
			usage: { ...full.usage, input: 190_000, output: 10, totalTokens: 190_010 },
		});
		sessionManager.appendCompaction("summary", kept, 190_010);
		harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 20_000 }],
			settings: { contextBudget: { enabled: true } },
			sessionManager,
			// A handler that does not promise to leave messages alone receives copies.
			extensionFactories: [(omk) => omk.on("context", () => undefined)],
		});
		harness.session.agent.state.messages = sessionManager.buildSessionContext().messages;
		harness.setResponses([fauxAssistantMessage("answered")]);

		await harness.session.prompt("next");

		expect(getAssistantTexts(harness).at(-1)).toBe("answered");
	});
});
