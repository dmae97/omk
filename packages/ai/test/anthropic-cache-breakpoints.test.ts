import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import {
	ANTHROPIC_MAX_CACHE_BREAKPOINTS,
	applyAnthropicMessageBreakpoints,
} from "../src/providers/anthropic-cache-breakpoints.ts";
import { streamOpenAICodexResponses } from "../src/providers/openai-codex-responses.ts";
import { streamOpenAICompletions } from "../src/providers/openai-completions.ts";
import type { Api, AssistantMessage, Context, Model, Tool } from "../src/types.ts";

class PayloadCaptured extends Error {}

function stopAfterPayload(capture: (payload: unknown) => void): (payload: unknown) => never {
	return (payload: unknown): never => {
		capture(payload);
		throw new PayloadCaptured();
	};
}

interface CapturedCacheBlock {
	cache_control?: { type: string; ttl?: string };
}

interface CapturedAnthropicPayload {
	tools?: CapturedCacheBlock[];
	system?: CapturedCacheBlock[];
	messages: Array<{ role: string; content: string | CapturedCacheBlock[] }>;
}

interface CapturedCodexPayload {
	prompt_cache_key?: string;
}

function makeAssistant<TApi extends Api>(
	model: Model<TApi>,
	content: AssistantMessage["content"] = [{ type: "text", text: "Acknowledged." }],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_000,
	};
}

function countCacheControls(node: unknown): number {
	if (!node || typeof node !== "object") return 0;
	if (Array.isArray(node)) return node.reduce((sum, item) => sum + countCacheControls(item), 0);
	let count = "cache_control" in node && (node as Record<string, unknown>).cache_control !== undefined ? 1 : 0;
	for (const value of Object.values(node)) count += countCacheControls(value);
	return count;
}

const sampleTools: Tool[] = [
	{ name: "zeta", description: "last", parameters: Type.Object({ z: Type.String() }) },
	{ name: "alpha", description: "first", parameters: Type.Object({ a: Type.String() }) },
];

describe("rolling prompt-cache breakpoints and provider retention", () => {
	const originalRetention = process.env.OMK_CACHE_RETENTION;

	beforeEach(() => {
		delete process.env.OMK_CACHE_RETENTION;
	});

	afterEach(() => {
		if (originalRetention === undefined) delete process.env.OMK_CACHE_RETENTION;
		else process.env.OMK_CACHE_RETENTION = originalRetention;
	});

	it("places rolling dual message breakpoints on multi-turn Anthropic requests without exceeding 4 total", async () => {
		const model = { ...getModel("anthropic", "claude-haiku-4-5"), baseUrl: "https://proxy.invalid/v1" };
		const context: Context = {
			systemPrompt: "Stable prefix.\nDynamic suffix.",
			systemPromptCacheBoundary: "Stable prefix.".length,
			tools: sampleTools,
			messages: [
				{ role: "user", content: "Turn 1", timestamp: 1 },
				makeAssistant(model),
				{ role: "user", content: "Turn 2", timestamp: 2 },
				makeAssistant(model),
				{ role: "user", content: "Turn 3", timestamp: 3 },
			],
		};

		let captured: CapturedAnthropicPayload | undefined;
		const s = streamAnthropic(model, context, {
			apiKey: "fake-key",
			cacheRetention: "long",
			onPayload: stopAfterPayload((p) => {
				captured = p as CapturedAnthropicPayload;
			}),
		});
		for await (const e of s) if (e.type === "error") break;

		expect(captured).toBeDefined();
		if (!captured) return;
		// Total breakpoints: 1 (tools) + 1 (system) + 2 (penultimate user + last user) = 4.
		expect(countCacheControls(captured)).toBe(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
		expect(captured.tools?.[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(captured.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		// Turn 1 (idx 0) uncached; Turn 2 (idx 2, penultimate user) cached; Turn 3 (idx 4, last user) cached.
		expect(typeof captured.messages[0].content).toBe("string");
		expect(Array.isArray(captured.messages[2].content)).toBe(true);
		expect(Array.isArray(captured.messages[4].content)).toBe(true);
		if (Array.isArray(captured.messages[2].content) && Array.isArray(captured.messages[4].content)) {
			expect(captured.messages[2].content[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
			expect(captured.messages[4].content[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		}
	});

	it("never exceeds 4 total breakpoints under Anthropic OAuth without a stable boundary", async () => {
		const model = { ...getModel("anthropic", "claude-haiku-4-5"), baseUrl: "https://proxy.invalid/v1" };
		const context: Context = {
			systemPrompt: "Unbounded system prompt",
			tools: sampleTools,
			messages: [
				{ role: "user", content: "Turn 1", timestamp: 1 },
				makeAssistant(model),
				{ role: "user", content: "Turn 2", timestamp: 2 },
				makeAssistant(model),
				{ role: "user", content: "Turn 3", timestamp: 3 },
			],
		};

		let captured: CapturedAnthropicPayload | undefined;
		const fakeOAuth = ["sk", "ant", "oat", "test-placeholder"].join("-");
		const s = streamAnthropic(model, context, {
			apiKey: fakeOAuth,
			onPayload: stopAfterPayload((p) => {
				captured = p as CapturedAnthropicPayload;
			}),
		});
		for await (const e of s) if (e.type === "error") break;

		expect(captured).toBeDefined();
		if (!captured) return;
		// OAuth identity block + system block = 2 system breakpoints, + 1 tool breakpoint = 3 -> only 1 left for messages.
		expect(countCacheControls(captured)).toBeLessThanOrEqual(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
		expect(Array.isArray(captured.messages[4].content)).toBe(true);
		if (Array.isArray(captured.messages[4].content)) {
			expect(captured.messages[4].content[0]?.cache_control).toEqual({ type: "ephemeral" });
		}
	});

	it("caches the latest non-thinking assistant block and preceding user message when the final message is assistant", () => {
		const params: MessageParam[] = [
			{ role: "user", content: "First question" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "deep thought", signature: "sig-1" },
					{ type: "text", text: "Partial continuation" },
				],
			},
		];

		applyAnthropicMessageBreakpoints(params, { type: "ephemeral" }, 2);

		expect(Array.isArray(params[0].content)).toBe(true);
		if (Array.isArray(params[0].content) && params[0].content[0]?.type === "text") {
			expect(params[0].content[0].cache_control).toEqual({ type: "ephemeral" });
		}
		if (Array.isArray(params[1].content)) {
			expect("cache_control" in params[1].content[0]).toBe(false);
			if (params[1].content[1]?.type === "text") {
				expect(params[1].content[1].cache_control).toEqual({ type: "ephemeral" });
			}
		}
	});

	it("places rolling dual conversation breakpoints on OpenRouter Anthropic completions within 4 total", async () => {
		const model = {
			...getModel("openrouter", "anthropic/claude-sonnet-4.5"),
			baseUrl: "https://proxy.invalid/v1",
		};
		const context: Context = {
			systemPrompt: "System prompt",
			tools: sampleTools,
			messages: [
				{ role: "user", content: "Turn 1", timestamp: 1 },
				makeAssistant(model),
				{ role: "user", content: "Turn 2", timestamp: 2 },
				makeAssistant(model),
				{ role: "user", content: "Turn 3", timestamp: 3 },
			],
		};

		let captured: CapturedAnthropicPayload | undefined;
		const s = streamOpenAICompletions(model, context, {
			apiKey: "fake-key",
			onPayload: stopAfterPayload((p) => {
				captured = p as CapturedAnthropicPayload;
			}),
		});
		for await (const e of s) if (e.type === "error") break;

		expect(captured).toBeDefined();
		if (!captured) return;
		// 1 system + 1 tool + 2 rolling user messages = 4 total
		expect(countCacheControls(captured)).toBe(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
		const userMsgs = captured.messages.filter((m) => m.role === "user");
		expect(userMsgs).toHaveLength(3);
		expect(typeof userMsgs[0].content).toBe("string");
		expect(Array.isArray(userMsgs[1].content)).toBe(true);
		expect(Array.isArray(userMsgs[2].content)).toBe(true);
		if (Array.isArray(userMsgs[1].content) && Array.isArray(userMsgs[2].content)) {
			expect(userMsgs[1].content[0]?.cache_control).toEqual({ type: "ephemeral" });
			expect(userMsgs[2].content[0]?.cache_control).toEqual({ type: "ephemeral" });
		}
	});

	it("omits prompt_cache_key on openai-codex-responses when cacheRetention is none", async () => {
		const model = {
			...getModel("openai-codex", "gpt-5.5"),
			baseUrl: "https://proxy.invalid/backend-api",
		};
		const context: Context = {
			systemPrompt: "Stable prefix.\nDynamic.",
			systemPromptCacheBoundary: "Stable prefix.".length,
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		};

		let captured: CapturedCodexPayload | undefined;
		const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" } }),
		).toString("base64url");
		const fakeJwt = `${header}.${payload}.sig`;

		const s = streamOpenAICodexResponses(model, context, {
			apiKey: fakeJwt,
			cacheRetention: "none",
			sessionId: "sess-1",
			onPayload: stopAfterPayload((p) => {
				captured = p as CapturedCodexPayload;
			}),
		});
		for await (const e of s) if (e.type === "error") break;

		expect(captured).toBeDefined();
		expect(captured?.prompt_cache_key).toBeUndefined();
	});
});
