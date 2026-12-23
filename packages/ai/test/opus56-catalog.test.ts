import { describe, expect, it } from "vitest";
import { applyCurrentThinkingMetadata } from "../scripts/catalog-thinking.ts";
import { getModels, getSupportedThinkingLevels } from "../src/models.ts";
import { getAnthropicCompat, supportsServerSideFallback } from "../src/providers/anthropic-compat.ts";
import {
	mapThinkingLevelToEffort,
	supportsAdaptiveThinking,
	supportsBedrockTemperature,
} from "../src/providers/bedrock-thinking.ts";
import type { Api, Model } from "../src/types.ts";

function requireAnthropicModel(id: string): Model<"anthropic-messages"> {
	const model = getModels("anthropic").find((candidate) => candidate.id === id);
	if (!model) throw new Error(`Missing anthropic/${id}`);
	return model as Model<"anthropic-messages">;
}

const CLAUDE_56_MODELS = [
	{
		id: "claude-opus-5-6",
		name: "Claude Opus 5.6",
		dotted: "anthropic/claude-opus-5.6",
		bedrockId: "anthropic.claude-opus-5-6",
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	},
	{
		id: "claude-sonnet-5-6",
		name: "Claude Sonnet 5.6",
		dotted: "anthropic/claude-sonnet-5.6",
		bedrockId: "anthropic.claude-sonnet-5-6",
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	},
] as const;

describe("Claude Opus 5.6 and Sonnet 5.6 catalog and provider contracts", () => {
	it.each(CLAUDE_56_MODELS)(
		"exposes anthropic/$id with 1M context, 128K output, and confirmed pricing",
		({ id, cost }) => {
			const model = requireAnthropicModel(id);
			expect(model.api).toBe("anthropic-messages");
			expect(model.reasoning).toBe(true);
			expect(model.contextWindow).toBe(1_000_000);
			expect(model.maxTokens).toBe(128_000);
			expect(model.input).toContain("image");
			expect(model.cost).toEqual(cost);
		},
	);

	it.each(CLAUDE_56_MODELS)(
		"keeps adaptive thinking always on through xhigh/max without temperature on $id",
		({ id }) => {
			const model = requireAnthropicModel(id);
			const levels = getSupportedThinkingLevels(model);
			expect(levels).not.toContain("off");
			expect(levels).not.toContain("minimal");
			expect(levels).toEqual(expect.arrayContaining(["low", "medium", "high", "xhigh", "max"]));
			expect(model.compat).toMatchObject({
				forceAdaptiveThinking: true,
				supportsDisabledThinking: false,
				supportsTemperature: false,
			});
			expect(getAnthropicCompat(model).supportsDisabledThinking).toBe(false);
			expect(getAnthropicCompat(model).supportsTemperature).toBe(false);
			expect(supportsServerSideFallback(model)).toBe(true);
		},
	);

	it("preserves off toggle on base claude-opus-5", () => {
		const opus5 = requireAnthropicModel("claude-opus-5");
		expect(getSupportedThinkingLevels(opus5)).toContain("off");
	});

	it.each(CLAUDE_56_MODELS)(
		"applies always-on adaptive thinking metadata for hyphenated and dotted $name IDs",
		({ id, name, dotted }) => {
			for (const candidateId of [id, dotted]) {
				const candidate: Model<Api> = {
					id: candidateId,
					name,
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: "https://api.anthropic.com",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 128_000,
				};
				applyCurrentThinkingMetadata(candidate);
				expect(candidate.thinkingLevelMap).toMatchObject({
					off: null,
					minimal: null,
					low: "low",
					medium: "medium",
					high: "high",
					xhigh: "xhigh",
					max: "max",
				});
				expect(candidate.compat).toMatchObject({
					forceAdaptiveThinking: true,
					supportsDisabledThinking: false,
					supportsTemperature: false,
				});
			}
		},
	);

	it.each(CLAUDE_56_MODELS)(
		"recognizes $name in Bedrock adaptive thinking, xhigh effort mapping, and temperature guard",
		({ name, bedrockId }) => {
			expect(supportsAdaptiveThinking(bedrockId)).toBe(true);
			expect(supportsBedrockTemperature(bedrockId)).toBe(false);
			const bedrockModel: Model<"bedrock-converse-stream"> = {
				id: bedrockId,
				name,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			};
			expect(mapThinkingLevelToEffort(bedrockModel, "xhigh")).toBe("xhigh");
		},
	);
});
