import type { AssistantMessage, Model } from "omk-ai";
import { describe, expect, it, vi } from "vitest";
import {
	buildFreshCriticContext,
	criticVerdictAllowsCompletion,
	GOAL_CRITIC_ENV,
	INDEPENDENT_CRITIC_VERDICT_SCHEMA,
	isGoalCriticEnabled,
	parseCriticVerdictFailClosed,
	runIndependentCritic,
} from "../src/core/goal-verify/independent-critic.ts";

const FAKE_MODEL = {
	id: "mock-critic",
	name: "Mock Critic",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
} as unknown as Model<string>;

function makeAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock-critic",
		usage: {
			input: 100,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 140,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("Fresh-Context Independent Critic", () => {
	it("checks opt-in flag precedence and builds fresh single-message context with zero prior trajectory", () => {
		expect(isGoalCriticEnabled({})).toBe(false);
		expect(isGoalCriticEnabled({ [GOAL_CRITIC_ENV]: "1" })).toBe(true);
		expect(isGoalCriticEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isGoalCriticEnabled({ OMK_HARNESS_V32: "1", [GOAL_CRITIC_ENV]: "0" })).toBe(false);

		const ctx = buildFreshCriticContext({
			objective: "Fix off-by-one in pagination",
			gitDiff: "+ const offset = page * limit;",
			verifyCommand: "npm test",
			verifyReceiptSummary: "exit 0 (4/4 tests passed)",
			round: 1,
		});
		expect(ctx.messages).toHaveLength(1);
		expect(ctx.messages[0]?.role).toBe("user");
		expect(ctx.systemPrompt).toContain("fresh-context code reviewer");
	});

	it("accepts valid pass verdict, blocks fail verdict, and fails closed on toolCall or malformed JSON", async () => {
		const passVerdict = await runIndependentCritic(
			{
				objective: "Add input validation",
				gitDiff: "+ if (!id) throw new Error('missing id');",
				verifyCommand: "vitest --run",
				verifyReceiptSummary: "exit 0",
				round: 1,
			},
			{
				model: FAKE_MODEL,
				complete: vi.fn(async () =>
					makeAssistantMessage([
						{
							type: "text",
							text: JSON.stringify({
								schema: INDEPENDENT_CRITIC_VERDICT_SCHEMA,
								status: "pass",
								summary: "Diff validates empty id and tests pass.",
								findings: [],
							}),
						},
					]),
				),
			},
		);
		expect(passVerdict).toMatchObject({ status: "pass", round: 1, findings: [] });
		expect(criticVerdictAllowsCompletion(passVerdict)).toBe(true);

		const failVerdict = await runIndependentCritic(
			{
				objective: "Preserve error code 400",
				gitDiff: "+ return 200;",
				verifyCommand: "vitest --run",
				verifyReceiptSummary: "exit 0",
				round: 1,
			},
			{
				model: FAKE_MODEL,
				complete: vi.fn(async () =>
					makeAssistantMessage([
						{
							type: "text",
							text: '```json\n{"schema":"omk-judge-verdict-1","status":"fail","summary":"Returns 200 instead of 400","findings":[{"severity":"critical","file":"src/api.ts","summary":"Wrong HTTP status","evidence":"diff line + return 200;"}]}\n```',
						},
					]),
				),
			},
		);
		expect(failVerdict.status).toBe("fail");
		expect(failVerdict.findings).toHaveLength(1);
		expect(criticVerdictAllowsCompletion(failVerdict)).toBe(false);

		const toolCallVerdict = await runIndependentCritic(
			{
				objective: "Check",
				gitDiff: "",
				verifyCommand: "vitest",
				verifyReceiptSummary: "exit 0",
				round: 1,
			},
			{
				model: FAKE_MODEL,
				complete: vi.fn(async () =>
					makeAssistantMessage([{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }]),
				),
			},
		);
		expect(toolCallVerdict.status).toBe("incomplete");
		expect(toolCallVerdict.incompleteReason).toContain("toolCall");
		expect(criticVerdictAllowsCompletion(toolCallVerdict, true)).toBe(false);
		expect(criticVerdictAllowsCompletion(toolCallVerdict, false)).toBe(true);

		expect(parseCriticVerdictFailClosed("not json at all", 2)).toMatchObject({
			status: "incomplete",
			round: 2,
			incompleteReason: "malformed JSON verdict",
		});
	});
});
