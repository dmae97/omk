import { describe, expect, it } from "vitest";
import {
	calculateCost,
	getModel,
	getModelPricingStatus,
	isCostComparableForRouting,
	resolveComparableCostUsd,
} from "../src/models.ts";
import type { Api, Model, Usage } from "../src/types.ts";

function makeUsage(input = 1000, output = 500): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

describe("N28: model pricing status separates known, free, and unknown rates", () => {
	it("classifies claude-opus-5-6 as unknown pricing and refuses to report it as free or comparable $0", () => {
		const opus56 = getModel("anthropic", "claude-opus-5-6");
		expect(opus56).toBeDefined();
		expect(getModelPricingStatus(opus56)).toBe("unknown");
		expect(getModelPricingStatus(opus56)).toBe("unknown");
		expect(isCostComparableForRouting(opus56)).toBe(false);

		const usage = makeUsage(10_000, 2_000);
		const cost = calculateCost(opus56, usage);
		expect(cost.pricingStatus).toBe("unknown");
		expect(resolveComparableCostUsd(cost)).toBeUndefined();
	});

	it("classifies confirmed paid models as known and computes positive comparable USD cost", () => {
		const sonnet46 = getModel("anthropic", "claude-sonnet-4-6");
		expect(sonnet46).toBeDefined();
		expect(getModelPricingStatus(sonnet46)).toBe("known");
		expect(getModelPricingStatus(sonnet46)).toBe("known");
		expect(isCostComparableForRouting(sonnet46)).toBe(true);

		const usage = makeUsage(1_000_000, 100_000);
		const cost = calculateCost(sonnet46, usage);
		expect(cost.pricingStatus).toBe("known");
		expect(cost.total).toBeGreaterThan(0);
		expect(resolveComparableCostUsd(cost)).toBe(cost.total);
	});

	it("classifies explicitly free models as free and comparable at $0", () => {
		const freeModel: Model<Api> = {
			id: "vendor/example-model:free",
			name: "Free Example",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 4096,
		};
		expect(getModelPricingStatus(freeModel)).toBe("free");
		expect(isCostComparableForRouting(freeModel)).toBe(true);

		const usage = makeUsage(10_000, 5_000);
		const cost = calculateCost(freeModel, usage);
		expect(cost.pricingStatus).toBe("free");
		expect(resolveComparableCostUsd(cost)).toBe(0);
	});

	it("respects explicit pricingStatus overrides including free and unknown", () => {
		const explicitFree: Model<Api> = {
			id: "local-ollama-model",
			name: "Local Model",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "http://localhost:11434/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			pricingStatus: "free",
			contextWindow: 32_768,
			maxTokens: 4096,
		};
		expect(getModelPricingStatus(explicitFree)).toBe("free");
		expect(resolveComparableCostUsd(calculateCost(explicitFree, makeUsage()))).toBe(0);

		const unconfirmedZero: Model<Api> = {
			...explicitFree,
			id: "future-flagship",
			pricingStatus: undefined,
		};
		expect(getModelPricingStatus(unconfirmedZero)).toBe("unknown");
		expect(isCostComparableForRouting(unconfirmedZero)).toBe(false);
		expect(resolveComparableCostUsd(calculateCost(unconfirmedZero, makeUsage()))).toBeUndefined();
	});
});
