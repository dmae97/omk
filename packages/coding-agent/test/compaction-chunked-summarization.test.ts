import type { StreamFn } from "omk-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Message, type Model } from "omk-ai";
import { describe, expect, it } from "vitest";
import {
	boundSerializedChunkText,
	computeSummaryInputTokenBudget,
	MAX_SUMMARY_CHUNKS,
	planConversationSummaryChunks,
} from "../src/core/compaction/chunked-summarization.ts";
import { generateSummary } from "../src/core/compaction/compaction.ts";
import { MESSAGE_TEXT_MAX_CHARS, serializeConversation } from "../src/core/compaction/utils.ts";

function makeModel(contextWindow: number): Model<"openai-completions"> {
	return {
		id: "test-summarizer",
		name: "Test Summarizer",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 1024,
	};
}

function userMsg(text: string): Message {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantMsg(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "openai",
		model: "test-summarizer",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("chunked compaction summarization", () => {
	it("bounds oversized [User] and [Assistant] prose blocks while preserving head and tail", () => {
		const bigUser = `HEAD-USER-${"x".repeat(MESSAGE_TEXT_MAX_CHARS + 5000)}-TAIL-USER`;
		const bigAssistant = `HEAD-ASST-${"y".repeat(MESSAGE_TEXT_MAX_CHARS + 5000)}-TAIL-ASST`;
		const serialized = serializeConversation([userMsg(bigUser), assistantMsg(bigAssistant)]);
		expect(serialized).toContain("HEAD-USER-");
		expect(serialized).toContain("-TAIL-USER");
		expect(serialized).toContain("HEAD-ASST-");
		expect(serialized).toContain("-TAIL-ASST");
		expect(serialized).toContain("middle characters truncated");
		expect(serialized.length).toBeLessThan(bigUser.length + bigAssistant.length);
	});

	it("keeps a single chunk unchanged when serialized messages fit inside the input budget", () => {
		const msgs: Message[] = [userMsg("short question"), assistantMsg("short answer")];
		const chunks = planConversationSummaryChunks(msgs, 5000);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toBe(serializeConversation(msgs));
	});

	it("splits oversized conversations into bounded chunks capped by MAX_SUMMARY_CHUNKS", () => {
		const msgs: Message[] = Array.from({ length: 40 }, (_, i) =>
			userMsg(`Turn ${i}: ${"segment-payload ".repeat(120)}`),
		);
		const chunks = planConversationSummaryChunks(msgs, 500, MAX_SUMMARY_CHUNKS);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.length).toBeLessThanOrEqual(MAX_SUMMARY_CHUNKS);
		expect(chunks[0]).toContain("Turn 0:");
		expect(chunks.at(-1)).toContain("Turn 39:");
	});

	it("bounds an individual oversized serialized chunk without dropping head or tail", () => {
		const huge = `START ${"한글토큰".repeat(2000)} END`;
		const bounded = boundSerializedChunkText(huge, 400);
		expect(bounded).toContain("START");
		expect(bounded).toContain("END");
		expect(bounded).toContain("omitted to fit summarizer budget");
		expect(bounded.length).toBeLessThan(huge.length);
	});

	it("folds oversized histories across sequential rolling chunks via <previous-summary>", async () => {
		const promptsSeen: string[] = [];
		const streamFn: StreamFn = (_model, context) => {
			const msg = context.messages[0];
			const text =
				msg.role === "user" && Array.isArray(msg.content)
					? msg.content.map((p) => (p.type === "text" ? p.text : "")).join("")
					: "";
			promptsSeen.push(text);
			const step = promptsSeen.length;
			const stream = createAssistantMessageEventStream();
			const out = assistantMsg(`## Goal\nRolled summary step ${step}`);
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message: out });
				stream.end(out);
			});
			return stream;
		};

		const messages = Array.from({ length: 12 }, (_, i) =>
			userMsg(`Message ${i}: ${"alpha-beta-gamma ".repeat(140)}`),
		);
		const result = await generateSummary(
			messages,
			makeModel(4096),
			1024,
			"test-key",
			undefined,
			undefined,
			"Keep file paths",
			"## Goal\nInitial goal",
			undefined,
			streamFn,
		);

		expect(promptsSeen.length).toBeGreaterThan(1);
		expect(promptsSeen[0]).toContain("## Goal\nInitial goal");
		expect(promptsSeen[1]).toContain("## Goal\nRolled summary step 1");
		expect(promptsSeen[1]).toContain("Additional focus: Keep file paths");
		expect(result).toBe(`## Goal\nRolled summary step ${promptsSeen.length}`);
	});

	it("returns infinite budget when model contextWindow is unset", () => {
		expect(computeSummaryInputTokenBudget(0, 1024, 500)).toBe(Number.POSITIVE_INFINITY);
	});
});
