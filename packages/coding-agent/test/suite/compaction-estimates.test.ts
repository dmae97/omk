/**
 * The token estimates that decide what compaction keeps, when it runs and which prompts are admitted,
 * checked through a real AgentSession and the requests the provider receives.
 */
import { type AssistantMessage, type Context, createAssistantMessageEventStream, fauxAssistantMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../../src/core/compaction/compaction.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { estimateTextTokens } from "../../src/core/text-token-estimate.ts";
import { createTestResourceLoader } from "../utilities.ts";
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

/** A 64k window whose system prompt alone is about `tokens` tokens. */
function smallWindow(tokens: number): HarnessOptions {
	return {
		models: [{ id: "faux-1", contextWindow: 64_000, maxTokens: 4096 }],
		resourceLoader: { ...createTestResourceLoader(), getSystemPrompt: () => "rule ".repeat((tokens * 4) / 5) },
	};
}

/** Prompts `count` times and returns how many compactions each prompt started. */
async function compactionsPerPrompt(h: Harness, count: number, words = 850): Promise<number[]> {
	const perPrompt: number[] = [];
	for (let turn = 0; turn < count; turn++) {
		const before = h.eventsOfType("compaction_start").length;
		await h.session.prompt(`turn ${turn} ${"question ".repeat(words)}`);
		perPrompt.push(h.eventsOfType("compaction_start").length - before);
	}
	return perPrompt;
}

function expectNoBackToBackCompactions(perPrompt: number[]): void {
	expect(perPrompt.filter((compactions) => compactions > 0).length).toBeGreaterThan(0);
	expect(perPrompt.join(" ")).not.toMatch(/[1-9] [1-9]/);
}

describe("the pre-prompt compaction check", () => {
	it("does not compact after every prompt once a compaction has committed", async () => {
		const h = await harness(smallWindow(25_000));
		const reply = (context: Context) =>
			fauxAssistantMessage(isSummaryRequest(context) ? "## Goal\nsummary" : "answer ".repeat(1100));
		h.setResponses(Array.from({ length: 60 }, () => reply));

		expectNoBackToBackCompactions(await compactionsPerPrompt(h, 12));
	});

	it("does not re-arm on its own estimate when the provider counts more tokens than it", async () => {
		const h = await harness({ ...smallWindow(28_000), settings: { compaction: { keepRecentTokens: 4000 } } });
		// A tokenizer denser than four characters per token: provider usage is 1.5 times the estimate.
		h.session.agent.streamFn = (model, context) => {
			const summary = isSummaryRequest(context);
			const size = JSON.stringify([context.systemPrompt, context.messages, context.tools]).length;
			const tokens = Math.ceil((size / 4) * 1.5);
			const message: AssistantMessage = {
				...fauxAssistantMessage(summary ? "## Goal\nsummary" : "answer ".repeat(200)),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: tokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: tokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
			return stream;
		};

		expectNoBackToBackCompactions(await compactionsPerPrompt(h, 14, 200));
	});

	it("counts the system prompt and tools right after a compaction, when no usage is fresh", async () => {
		const manager = SessionManager.inMemory();
		let timestamp = 1;
		let keptFrom = "";
		for (let turn = 0; turn < 8; turn++) {
			const id = manager.appendMessage({ role: "user", content: `turn ${turn} ask`, timestamp: timestamp++ });
			manager.appendMessage(fauxAssistantMessage("a".repeat(5000), { timestamp: timestamp++ }));
			if (turn === 1) keptFrom = id;
		}
		manager.appendCompaction("earlier summary", keptFrom, 50_000);
		const h = await harness({
			...smallWindow(40_000),
			sessionManager: manager,
			settings: { compaction: { keepRecentTokens: 2000 } },
		});
		h.session.agent.state.messages = manager.buildSessionContext().messages;
		const sent: string[] = [];
		h.setResponses(Array.from({ length: 4 }, () => recording(sent, () => fauxAssistantMessage("ok"))));

		await h.session.prompt("continue");

		expect(h.eventsOfType("compaction_start")).toHaveLength(1);
		expect(sent.at(-1)).not.toContain("turn 2 ask");
	});
});
