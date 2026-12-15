import type Anthropic from "@anthropic-ai/sdk";
import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { calculateCost, getModel } from "../src/models.ts";
import { parseBedrockUsage } from "../src/providers/amazon-bedrock.ts";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import { streamGoogle } from "../src/providers/google.ts";
import { resolveOpenAIPromptCacheKey } from "../src/providers/openai-prompt-cache.ts";
import { processResponsesStream } from "../src/providers/openai-responses-shared.ts";
import { parseResponsesUsage } from "../src/providers/openai-responses-usage.ts";
import { canonicalJsonStringify, normalizeToolParameters, stableTools } from "../src/providers/tool-schema.ts";
import type { AssistantMessage, Context, Model, Tool } from "../src/types.ts";
import {
	applyAnthropicUsageUpdate,
	cacheReadShare,
	cumulativeCacheReadShare,
	nonNegativeTokenCount,
	parseGoogleUsageMetadata,
} from "../src/usage-share.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

function createSseResponse(events: Array<{ event: string; data: unknown }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n`).join("\n");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function createFakeAnthropicClient(response: Response): Anthropic {
	return {
		messages: { create: () => ({ asResponse: async () => response }) },
	} as unknown as Anthropic;
}

describe("streaming prompt cache hardening", () => {
	it("tracks multi-turn Anthropic streaming cache hit-rate and normalizes shared streaming usage helpers", async () => {
		const model = getModel("anthropic", "claude-opus-4-8");
		const warmTurns = [
			{ input: 400, cacheRead: 0, cacheWrite: 8_000, cacheWrite1h: 8_000 },
			{ input: 200, cacheRead: 8_000, cacheWrite: 300, cacheWrite1h: 0 },
			{ input: 150, cacheRead: 8_300, cacheWrite: 150, cacheWrite1h: 0 },
		];
		const usages = [];
		for (const turn of warmTurns) {
			const resp = createSseResponse([
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "msg_warm",
							usage: {
								input_tokens: turn.input,
								output_tokens: 0,
								cache_read_input_tokens: turn.cacheRead,
								cache_creation_input_tokens: turn.cacheWrite,
								cache_creation: { ephemeral_1h_input_tokens: turn.cacheWrite1h },
							},
						},
					},
				},
				{
					event: "content_block_start",
					data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
				{
					event: "message_delta",
					data: {
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: {
							input_tokens: turn.input,
							output_tokens: 40,
							cache_read_input_tokens: turn.cacheRead,
							cache_creation_input_tokens: turn.cacheWrite,
						},
					},
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			]);
			const ctx: Context = {
				systemPrompt: "Stable prefix\ndynamic suffix",
				systemPromptCacheBoundary: "Stable prefix".length,
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			};
			const msg = await streamAnthropic(model, ctx, { client: createFakeAnthropicClient(resp) }).result();
			usages.push(msg.usage);
		}
		expect(cumulativeCacheReadShare(usages)).toBeCloseTo(16_300 / 25_500, 10);

		const target = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, totalTokens: 0 };
		applyAnthropicUsageUpdate(
			target,
			{
				input_tokens: 200,
				output_tokens: 0,
				cache_read_input_tokens: 4_000,
				cache_creation_input_tokens: 8_000,
				cache_creation: { ephemeral_1h_input_tokens: 8_000 },
			},
			true,
		);
		applyAnthropicUsageUpdate(
			target,
			{
				input_tokens: -50,
				output_tokens: 20,
				cache_read_input_tokens: 4_000,
				cache_creation_input_tokens: 1_000,
			},
			false,
		);
		expect(target.input).toBe(0);
		expect(target.cacheWrite).toBe(1_000);
		expect(target.cacheWrite1h).toBe(1_000);
		expect(target.totalTokens).toBe(5_020);
		expect(nonNegativeTokenCount(Number.NaN)).toBe(0);
		expect(nonNegativeTokenCount(Number.POSITIVE_INFINITY)).toBe(0);
		expect(nonNegativeTokenCount(-12)).toBe(0);
	});

	it("sanitizes OpenAI Responses, Google Vertex helper, and Bedrock streaming cache usage with totalTokens fallback", async () => {
		const responsesModel: Model<"openai-responses"> = {
			id: "gpt-5.6",
			name: "GPT-5.6",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.125 },
			contextWindow: 400_000,
			maxTokens: 128_000,
		};
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: responsesModel.api,
			provider: responsesModel.provider,
			model: responsesModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		async function* events(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				response: {
					id: "resp_neg",
					status: "completed",
					usage: {
						input_tokens: 1_000,
						output_tokens: -25,
						total_tokens: Number.POSITIVE_INFINITY,
						input_tokens_details: { cached_tokens: -400, cache_write_tokens: 0 },
					},
				},
			} as unknown as ResponseStreamEvent;
		}
		await processResponsesStream(events(), output, new AssistantMessageEventStream(), responsesModel);
		expect(output.usage.input).toBe(1_000);
		expect(output.usage.cacheRead).toBe(0);
		expect(output.usage.output).toBe(0);
		expect(output.usage.totalTokens).toBe(1_000);
		expect(output.usage.cost.cacheRead).toBe(0);
		expect(parseResponsesUsage({ input_tokens: 1_000, input_tokens_details: { cached_tokens: -50 } }).cacheRead).toBe(
			0,
		);

		const k1 = resolveOpenAIPromptCacheKey(
			{ systemPrompt: "Stable\nDynamic 1", systemPromptCacheBoundary: 6, messages: [] },
			"s1",
			"openai/gpt-5.6",
		);
		const k2 = resolveOpenAIPromptCacheKey(
			{ systemPrompt: "Stable\nDynamic 2", systemPromptCacheBoundary: 6, messages: [] },
			"s2",
			"openai/gpt-5.6",
		);
		expect(k1).toBeDefined();
		expect(k1).toBe(k2);

		const gSkewed = parseGoogleUsageMetadata({
			promptTokenCount: 400,
			cachedContentTokenCount: 1_200,
			candidatesTokenCount: 50,
			totalTokenCount: 1_250,
		});
		expect(gSkewed.input).toBe(0);
		expect(gSkewed.cacheRead).toBe(1_200);
		expect(gSkewed.totalTokens).toBe(1_250);

		const bUsage = parseBedrockUsage({
			inputTokens: 200,
			outputTokens: 50,
			cacheReadInputTokens: 3_000,
			cacheWriteInputTokens: 500,
		});
		expect(bUsage.totalTokens).toBe(3_750);
		expect(parseBedrockUsage({ inputTokens: -10, outputTokens: Number.NaN, cacheReadInputTokens: -5 })).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
		});

		const opus = getModel("anthropic", "claude-opus-4-8");
		const skewedResp = createSseResponse([
			{
				event: "message_start",
				data: {
					type: "message_start",
					message: {
						id: "msg_skewed",
						usage: {
							input_tokens: 200,
							output_tokens: 0,
							cache_read_input_tokens: 4_000,
							cache_creation_input_tokens: 8_000,
							cache_creation: { ephemeral_1h_input_tokens: 8_000 },
						},
					},
				},
			},
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "message_delta",
				data: {
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: {
						input_tokens: -50,
						output_tokens: 20,
						cache_read_input_tokens: 4_000,
						cache_creation_input_tokens: 1_000,
					},
				},
			},
			{ event: "message_stop", data: { type: "message_stop" } },
		]);
		const skewed = await streamAnthropic(
			opus,
			{ messages: [{ role: "user", content: "skewed", timestamp: Date.now() }] },
			{ client: createFakeAnthropicClient(skewedResp) },
		).result();
		expect(skewed.usage.input).toBe(0);
		expect(skewed.usage.cacheWrite1h).toBe(1_000);
		expect(skewed.usage.cost.cacheWrite).toBeCloseTo(0.01, 10);

		const origFetch = globalThis.fetch;
		try {
			const sse = `data: ${JSON.stringify({
				candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 400,
					cachedContentTokenCount: 1_200,
					candidatesTokenCount: 50,
					totalTokenCount: 1_250,
				},
			})}\n\n`;
			globalThis.fetch = (async () =>
				new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
			const gMsg = await streamGoogle(
				getModel("google", "gemini-2.5-pro"),
				{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
				{ apiKey: "test-key" },
			).result();
			expect(gMsg.usage.input).toBe(0);
			expect(gMsg.usage.cost.input).toBe(0);
			expect(cacheReadShare(gMsg.usage)).toBe(1);
		} finally {
			globalThis.fetch = origFetch;
		}

		const badUsage = {
			input: -100,
			output: 50,
			cacheRead: -500,
			cacheWrite: 1_000,
			cacheWrite1h: 5_000,
			totalTokens: 1_050,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(opus, badUsage);
		expect(badUsage.cost.input).toBe(0);
		expect(badUsage.cost.cacheRead).toBe(0);
		expect(badUsage.cost.cacheWrite).toBeCloseTo(0.01, 10);

		const cyc: Record<string, unknown> = { type: "object", properties: {} };
		cyc.self = cyc;
		expect(canonicalJsonStringify(cyc)).toContain("[Circular]");
		expect(normalizeToolParameters(cyc as unknown as Tool["parameters"])).toMatchObject({ type: "object" });
		const sorted = stableTools([
			{ name: "zeta", description: "z", parameters: { type: "object", properties: {} } },
			{ name: "alpha", description: undefined as unknown as string, parameters: cyc },
		] as unknown as Tool[]);
		expect(sorted.map((t) => t.name)).toEqual(["alpha", "zeta"]);
	});
});
