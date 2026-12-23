/**
 * What compaction must not lose, checked through a real AgentSession and the requests the provider receives:
 * the earlier summary and the request of the turn still in progress.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "omk-ai";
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

const HISTORY_SUMMARY = "## Goal\nHISTORY-MARKER: ship billing v2, never touch auth/.";
const PREFIX_SUMMARY = "## Original Request\nfix the log";

/** Answers summarizer calls with a history or turn-prefix summary; records every ordinary request. */
function summarizingFactory(sent: string[], reply: (request: number) => ReturnType<typeof fauxAssistantMessage>) {
	return (context: Context) => {
		if (isSummaryRequest(context)) {
			return fauxAssistantMessage(
				requestText(context).includes("PREFIX of a turn") ? PREFIX_SUMMARY : HISTORY_SUMMARY,
			);
		}
		sent.push(requestText(context));
		return reply(sent.length);
	};
}

function seedHistoryThenLongTurn(h: Harness): void {
	const manager = h.sessionManager;
	let timestamp = 1;
	const user = (text: string) => manager.appendMessage({ role: "user", content: text, timestamp: timestamp++ });
	const reply = (...args: Parameters<typeof fauxAssistantMessage>) =>
		manager.appendMessage({ ...fauxAssistantMessage(...args), timestamp: timestamp++ });
	const result = (id: string, name: string, text: string) =>
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: timestamp++,
		});

	user(`TASK: ship billing v2.\nNEVER: touch the auth module.\n${"d".repeat(4000)}`);
	reply([fauxToolCall("read", { path: "src/billing.ts" }, { id: "r0" })], { stopReason: "toolUse" });
	result("r0", "read", "export const billing = 1;");
	reply("done ".repeat(2000));
	user(`fix this log\n${"L".repeat(24_000)}`);
	for (let index = 0; index < 8; index++) {
		reply([fauxToolCall("bash", { command: `step ${index}` }, { id: `k${index}` })], { stopReason: "toolUse" });
		result(`k${index}`, "bash", "r".repeat(8000));
	}
	reply("turn 2 finished");
	h.session.agent.state.messages = manager.buildSessionContext().messages;
}

function occurrences(text: string, fragment: string): number {
	return text.split(fragment).length - 1;
}

describe("the earlier summary survives later compactions", () => {
	it("keeps it when a second /compact splits the only kept turn", async () => {
		const h = await harness();
		seedHistoryThenLongTurn(h);
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 10 }, () => summarizingFactory(sent, () => fauxAssistantMessage("ok"))));

		const first = await h.session.compact();
		expect(first.summary).toContain("HISTORY-MARKER");
		const second = await h.session.compact();
		await h.session.prompt("continue");

		expect(second.summary).toContain("HISTORY-MARKER");
		expect(second.summary).toContain("**Turn Context (split turn):**");
		expect(second.summary).toContain("fix the log");
		expect(occurrences(second.summary, "<read-files>")).toBe(1);
		expect(occurrences(second.summary, "## Preserved Rules & Invariants")).toBe(1);
		expect(second.summary).toContain("NEVER: touch the auth module.");
		expect(sent.at(-1)).toContain("HISTORY-MARKER");
	});

	it("keeps it when a turn overflows twice and the retry splits it", async () => {
		const h = await harness({ settings: { retry: { enabled: false } } });
		writeFileSync(join(h.tempDir, "f.txt"), "y".repeat(8000));
		h.sessionManager.appendMessage({ role: "user", content: "TURN1: never touch auth/.", timestamp: 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage("z".repeat(40_000), { timestamp: 2 }));
		h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;

		const overflow = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			});
		const read = (request: number) =>
			fauxAssistantMessage([fauxToolCall("read", { path: "f.txt" }, { id: `r${request}` })], {
				stopReason: "toolUse",
			});
		const sent: string[] = [];
		const factory = summarizingFactory(sent, (request) =>
			request <= 3 ? read(request) : request <= 5 ? overflow() : fauxAssistantMessage("finished"),
		);
		h.setResponses(Array.from({ length: 30 }, () => factory));

		await h.session.prompt(`fix this\n${"L".repeat(60_000)}`);
		await h.session.agent.waitForIdle();

		const compactions = h.sessionManager.getBranch().filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(2);
		expect(compactions[1]?.summary).toContain("HISTORY-MARKER");
		expect(sent.at(-1)).toContain("HISTORY-MARKER");
	});
});
