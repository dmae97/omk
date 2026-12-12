import { getModel } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import {
	AdaptiveCacheRetentionTracker,
	estimateContextInputTokens,
	parsePromptCacheRetention,
	resolveEffectiveCacheRetention,
} from "../src/core/prompt-cache-retention.ts";
import { createSdkProviderStream } from "../src/core/sdk-provider-stream.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const opusModel = getModel("anthropic", "claude-opus-4-6");
const fireworksModel = {
	...opusModel,
	provider: "fireworks",
	compat: { supportsLongCacheRetention: false },
};

describe("prompt-cache-retention", () => {
	it("parses valid retention settings and ignores unknown strings", () => {
		expect(parsePromptCacheRetention("none")).toBe("none");
		expect(parsePromptCacheRetention("short")).toBe("short");
		expect(parsePromptCacheRetention("long")).toBe("long");
		expect(parsePromptCacheRetention("auto")).toBe("auto");
		expect(parsePromptCacheRetention(" AUTO ")).toBe("auto");
		expect(parsePromptCacheRetention("invalid")).toBeUndefined();
		expect(parsePromptCacheRetention(undefined)).toBeUndefined();
	});

	it("persists and resolves cacheRetention via SettingsManager", () => {
		const settings = SettingsManager.inMemory({});
		expect(settings.getCacheRetention()).toBeUndefined();
		settings.setCacheRetention("auto");
		expect(settings.getCacheRetention()).toBe("auto");
		settings.setCacheRetention("long");
		expect(settings.getCacheRetention()).toBe("long");
		settings.setCacheRetention(undefined);
		expect(settings.getCacheRetention()).toBeUndefined();
	});

	it("honors explicit option > OMK_CACHE_RETENTION env > settings > provider default", () => {
		const baseContext = {
			systemPrompt: "sys",
			messages: [{ role: "user" as const, content: "hi", timestamp: 1 }],
		};

		// Explicit "none" (e.g., compaction/advisory judge) always wins over env and settings.
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: baseContext,
				explicitOption: "none",
				envValue: "long",
				settingsValue: "auto",
			}),
		).toBe("none");

		// Env wins over settings.
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: baseContext,
				envValue: "long",
				settingsValue: "short",
			}),
		).toBe("long");

		// Unset everywhere preserves provider default (undefined).
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: baseContext,
			}),
		).toBeUndefined();
	});

	it("promotes auto retention to long only when reasoning depth, context size, or turn duration justify it", () => {
		const smallOneShot = {
			systemPrompt: "You are concise.",
			messages: [{ role: "user" as const, content: "2 + 2?", timestamp: 1 }],
		};

		// Trivial 1-shot prompt stays short even with high reasoning.
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: smallOneShot,
				reasoning: "high",
				settingsValue: "auto",
			}),
		).toBe("short");

		// Multi-turn + high/xhigh/max reasoning promotes to long.
		const multiTurn = {
			systemPrompt: "You are concise.",
			messages: [
				{ role: "user" as const, content: "step 1", timestamp: 1 },
				{
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "done 1" }],
					api: opusModel.api,
					provider: opusModel.provider,
					model: opusModel.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 2,
				},
				{ role: "user" as const, content: "step 2", timestamp: 3 },
			],
		};
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: multiTurn,
				reasoning: "xhigh",
				settingsValue: "auto",
			}),
		).toBe("long");

		// Large context (>= 24K est tokens) promotes to long even without deep reasoning.
		const largeContext = {
			systemPrompt: "x".repeat(100_000),
			messages: [{ role: "user" as const, content: "review", timestamp: 1 }],
		};
		expect(estimateContextInputTokens(largeContext)).toBeGreaterThanOrEqual(24_000);
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: largeContext,
				reasoning: "low",
				settingsValue: "auto",
			}),
		).toBe("long");

		// Slow previous turn (>= 120s) promotes to long to beat Anthropic's 5m TTL.
		expect(
			resolveEffectiveCacheRetention({
				model: opusModel,
				context: smallOneShot,
				reasoning: "low",
				settingsValue: "auto",
				lastTurnDurationMs: 135_000,
			}),
		).toBe("long");

		// Fails closed to short when model compat disables long cache retention.
		expect(
			resolveEffectiveCacheRetention({
				model: fireworksModel,
				context: largeContext,
				reasoning: "xhigh",
				settingsValue: "auto",
				lastTurnDurationMs: 200_000,
			}),
		).toBe("short");
	});

	it("tracks monotonic turn durations per provider stream cleanly", () => {
		let nowMs = 1_000;
		const tracker = new AdaptiveCacheRetentionTracker(() => nowMs);
		expect(tracker.lastTurnDurationMs).toBeUndefined();

		const endTurn = tracker.beginTurn();
		nowMs += 145_000;
		endTurn();
		expect(tracker.lastTurnDurationMs).toBe(145_000);

		// Calling endTurn twice is a no-op.
		nowMs += 50_000;
		endTurn();
		expect(tracker.lastTurnDurationMs).toBe(145_000);
	});
});

describe("createSdkProviderStream cacheRetention wiring", () => {
	const originalRetention = process.env.OMK_CACHE_RETENTION;
	const originalAdaptiveEffort = process.env.OMK_ADAPTIVE_EFFORT;

	beforeEach(() => {
		delete process.env.OMK_CACHE_RETENTION;
		process.env.OMK_ADAPTIVE_EFFORT = "0";
	});

	afterEach(() => {
		if (originalRetention === undefined) delete process.env.OMK_CACHE_RETENTION;
		else process.env.OMK_CACHE_RETENTION = originalRetention;
		if (originalAdaptiveEffort === undefined) delete process.env.OMK_ADAPTIVE_EFFORT;
		else process.env.OMK_ADAPTIVE_EFFORT = originalAdaptiveEffort;
	});

	it("applies auto cacheRetention from SettingsManager and honors explicit none overrides", async () => {
		const settingsManager = SettingsManager.inMemory({ cacheRetention: "auto" });
		const fakeRegistry = {
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "fake-key", headers: {}, oauth: false }),
		} as unknown as ModelRegistry;
		const streamFn = createSdkProviderStream({ modelRegistry: fakeRegistry, settingsManager });
		const testModel = { ...opusModel, baseUrl: "https://proxy.invalid/v1" };
		const multiTurnContext = {
			systemPrompt: "Stable system.",
			messages: [
				{ role: "user" as const, content: "Turn 1", timestamp: 1 },
				{
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "Reply 1" }],
					api: testModel.api,
					provider: testModel.provider,
					model: testModel.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 2,
				},
				{ role: "user" as const, content: "Turn 2", timestamp: 3 },
			],
		};

		let autoPayload: { system?: Array<{ cache_control?: unknown }> } | undefined;
		const autoStream = await streamFn(testModel, multiTurnContext, {
			reasoning: "high",
			onPayload: (payload) => {
				autoPayload = payload as typeof autoPayload;
				throw new Error("stop-after-capture");
			},
		});
		for await (const event of autoStream) if (event.type === "error") break;
		expect(autoPayload?.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

		let nonePayload: { system?: Array<{ cache_control?: unknown }> } | undefined;
		const noneStream = await streamFn(testModel, multiTurnContext, {
			reasoning: "high",
			cacheRetention: "none",
			onPayload: (payload) => {
				nonePayload = payload as typeof nonePayload;
				throw new Error("stop-after-capture");
			},
		});
		for await (const event of noneStream) if (event.type === "error") break;
		expect(nonePayload?.system?.[0]?.cache_control).toBeUndefined();
	});
});
