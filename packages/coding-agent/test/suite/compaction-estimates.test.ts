/**
 * The token estimates that decide what compaction keeps, when it runs and which prompts are admitted,
 * checked through a real AgentSession and the requests the provider receives.
 */
import { type Context, fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../../src/core/compaction/compaction.ts";
import { estimateTextTokens } from "../../src/core/text-token-estimate.ts";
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

describe("Korean, Japanese and Chinese text counts at about one token per character", () => {
	it("keeps about keepRecentTokens of Korean history, not three times that", async () => {
		const h = await harness();
		const korean = "결제 모듈의 재시도 로직을 확인했고 누락된 예외 처리를 보강했습니다. ".repeat(20);
		seed(
			h,
			200,
			() => korean,
			() => korean,
		);
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 40 }, () => recording(sent, () => fauxAssistantMessage("ok"))));

		await h.session.compact();
		await h.session.prompt("continue");

		const keptTokens = estimateTextTokens(sent.at(-1) ?? "").tokens;
		expect(keptTokens).toBeGreaterThan(17_000);
		expect(keptTokens).toBeLessThan(23_000);
	});

	it.each([
		["Korean", "결제 모듈의 재시도 로직을 확인했고 누락된 예외 처리를 보강했습니다. "],
		["Japanese", "決済モジュールの再試行ロジックを確認し、不足していた例外処理を追加しました。"],
		["Chinese", "检查支付模块的重试逻辑并补充缺失的异常处理代码路径和日志记录。"],
	])("estimates %s close to the repository's own estimator", (_language, sentence) => {
		const text = sentence.repeat(50);
		const estimate = estimateTokens({ role: "user", content: text, timestamp: 0 });
		const reference = estimateTextTokens(text).tokens;

		expect(estimate / reference).toBeGreaterThan(0.85);
		expect(estimate / reference).toBeLessThan(1.25);
	});

	it("leaves ASCII estimates at four characters per token", () => {
		const code = "const total = items.reduce((sum, item) => sum + item.price, 0); // ascii\n".repeat(40);

		expect(estimateTokens({ role: "user", content: code, timestamp: 0 })).toBe(Math.ceil(code.length / 4));
	});
});
