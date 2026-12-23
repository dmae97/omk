/**
 * The token estimates that decide what compaction keeps, when it runs and which prompts are admitted,
 * checked through a real AgentSession and the requests the provider receives.
 */
import { type Context, fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

async function harness(options: HarnessOptions = {}): Promise<Harness> {
	const created = await createHarness(options);
	harnesses.push(created);
	return created;
}

function isSummaryRequest(context: Context): boolean {
	return context.systemPrompt?.startsWith("You are a context summarization assistant") === true;
}

function requestText(context: Context): string {
	return context.messages.map((message) => getMessageText(message)).join("\n");
}

/** Answers summarizer calls with a fixed summary and records every ordinary request. */
function recording(sent: string[], reply: () => ReturnType<typeof fauxAssistantMessage>) {
	return (context: Context) => {
		if (isSummaryRequest(context)) return fauxAssistantMessage("## Goal\nsummary");
		sent.push(requestText(context));
		return reply();
	};
}

function seed(h: Harness, turns: number, user: (turn: number) => string, reply: (turn: number) => string): void {
	for (let turn = 0; turn < turns; turn++) {
		h.sessionManager.appendMessage({ role: "user", content: user(turn), timestamp: 2 * turn + 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage(reply(turn), { timestamp: 2 * turn + 2 }));
	}
	h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;
}

/** `!!` runs: shown and stored, never sent to the model. */
function recordHiddenOutput(h: Harness, runs: number): void {
	for (let run = 0; run < runs; run++) {
		h.session.recordBashResult(
			"npm test",
			{ output: "o".repeat(50_000), exitCode: 0, cancelled: false, truncated: false },
			{ excludeFromContext: true },
		);
	}
}

describe("text that is never sent costs no tokens", () => {
	it("does not let !! output use up the recent window", async () => {
		const h = await harness();
		seed(
			h,
			20,
			(turn) => `turn ${turn} question ${"q".repeat(400)}`,
			(turn) => `turn ${turn} answer ${"a".repeat(6000)}`,
		);
		recordHiddenOutput(h, 2);
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 4 }, () => recording(sent, () => fauxAssistantMessage("ok"))));

		await h.session.compact();
		await h.session.prompt("continue");

		expect(sent.at(-1)).toContain("turn 19 answer");
		expect(sent.at(-1)).toContain("turn 12 question");
	});

	it("does not let display-only reports use up the recent window", async () => {
		const h = await harness();
		seed(
			h,
			20,
			(turn) => `turn ${turn} question ${"q".repeat(400)}`,
			(turn) => `turn ${turn} answer ${"a".repeat(6000)}`,
		);
		h.sessionManager.appendCustomMessageEntry("skill-sections", "report ".repeat(15_000), true);
		h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 4 }, () => recording(sent, () => fauxAssistantMessage("ok"))));

		await h.session.compact();
		await h.session.prompt("continue");

		expect(sent.at(-1)).toContain("turn 12 question");
	});

	it("admits a prompt that fits although !! output does not", async () => {
		const h = await harness({ models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 4096 }] });
		seed(
			h,
			1,
			() => "hello",
			() => "hi",
		);
		recordHiddenOutput(h, 2);
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 4 }, () => recording(sent, () => fauxAssistantMessage("ok"))));

		await h.session.prompt(`please check ${"w ".repeat(30_000)}`);

		expect(sent).toHaveLength(1);
	});

	it("retries an overflowed request although !! output would not fit the window", async () => {
		const h = await harness({
			models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 2048 }],
			settings: { retry: { enabled: false } },
		});
		seed(
			h,
			6,
			(turn) => `turn ${turn} ${"q".repeat(2000)}`,
			(turn) => `answer ${turn} ${"a".repeat(2000)}`,
		);
		recordHiddenOutput(h, 2);
		const sent: string[] = [];
		const factory = recording(sent, () =>
			sent.length === 1
				? fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "prompt is too long: 40000 tokens > 32000 maximum",
					})
				: fauxAssistantMessage("finished"),
		);
		h.setResponses(Array.from({ length: 30 }, () => factory));

		await h.session.prompt(`do it ${"z".repeat(32_000)}`);
		await h.session.agent.waitForIdle();

		expect(sent).toHaveLength(2);
		const overflow = h.eventsOfType("compaction_end").filter((event) => event.reason === "overflow");
		expect(overflow.map((event) => event.errorMessage)).toEqual([undefined]);
	});
});
