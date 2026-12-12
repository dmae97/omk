import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}
	class BedrockRuntimeClient {
		destroy() {}
		send(): Promise<never> {
			return Promise.reject(new Error("mock send"));
		}
	}
	class ConverseStreamCommand {
		readonly input: unknown;
		constructor(input: unknown) {
			this.input = input;
		}
	}
	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: {
			END_TURN: "end_turn",
			STOP_SEQUENCE: "stop_sequence",
			MAX_TOKENS: "max_tokens",
			MODEL_CONTEXT_WINDOW_EXCEEDED: "model_context_window_exceeded",
			TOOL_USE: "tool_use",
		},
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { getModel } from "../src/models.ts";
import { streamBedrock } from "../src/providers/amazon-bedrock.ts";
import type { Context } from "../src/types.ts";

const model = getModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");

function countCachePoints(node: unknown): number {
	if (!node || typeof node !== "object") return 0;
	if (Array.isArray(node)) return node.reduce((sum, item) => sum + countCachePoints(item), 0);
	let count = "cachePoint" in node && (node as Record<string, unknown>).cachePoint !== undefined ? 1 : 0;
	for (const value of Object.values(node)) count += countCachePoints(value);
	return count;
}

describe("Bedrock Converse prompt-cache breakpoints and deterministic tools", () => {
	it("sorts tools deterministically and places up to 4 total cachePoints across tools, system, and rolling messages", async () => {
		const context: Context = {
			systemPrompt: "Stable system prompt",
			tools: [
				{ name: "zeta", description: "last", parameters: Type.Object({ z: Type.String() }) },
				{ name: "alpha", description: "first", parameters: Type.Object({ a: Type.String() }) },
			],
			messages: [
				{ role: "user", content: "Turn 1", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "Reply 1" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: "Turn 2", timestamp: 3 },
				{
					role: "assistant",
					content: [{ type: "text", text: "Reply 2" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 4,
				},
				{ role: "user", content: "Turn 3", timestamp: 5 },
			],
		};

		let captured:
			| {
					toolConfig?: { tools?: Array<{ toolSpec?: { name?: string }; cachePoint?: unknown }> };
					messages: unknown[];
			  }
			| undefined;
		const s = streamBedrock(model, context, {
			cacheRetention: "long",
			signal: AbortSignal.abort(),
			onPayload: (payload) => {
				captured = payload as typeof captured;
				return payload;
			},
		});
		for await (const e of s) if (e.type === "error") break;

		expect(captured).toBeDefined();
		if (!captured) return;
		expect(countCachePoints(captured)).toBe(4);
		// Tools sorted alpha -> zeta, followed by cachePoint.
		expect(captured.toolConfig?.tools?.map((t) => t.toolSpec?.name ?? "cachePoint")).toEqual([
			"alpha",
			"zeta",
			"cachePoint",
		]);
		// Rolling dual user checkpoints: Turn 2 (idx 2) and Turn 3 (idx 4), not Turn 1 (idx 0).
		expect(countCachePoints(captured.messages[0])).toBe(0);
		expect(countCachePoints(captured.messages[2])).toBe(1);
		expect(countCachePoints(captured.messages[4])).toBe(1);
	});
});
