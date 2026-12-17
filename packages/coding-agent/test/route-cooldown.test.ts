import type { Api, AssistantMessage, Model } from "omk-ai";
import { describe, expect, it } from "vitest";
import { switchFailoverModel } from "../src/core/failover-model-switch.ts";
import { classifyAssistantError } from "../src/core/provider-error-classification.ts";
import { isRetryableAssistantError } from "../src/core/provider-retry.ts";
import { planRetryWait } from "../src/core/quota-retry-policy.ts";
import {
	AUTH_COOLDOWN_MS,
	QUOTA_COOLDOWN_MS,
	RATE_LIMIT_MAX_COOLDOWN_MS,
	RouteCooldownTracker,
	TRANSIENT_COOLDOWN_MS,
} from "../src/core/route-cooldown.ts";

function fakeModel(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

function erroredAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: "provider error",
		timestamp: 0,
		...overrides,
	};
}

describe("typed provider error propagation and route cooldown", () => {
	it("classifies structured Anthropic/OpenAI error metadata and honors structured retryAfterMs", () => {
		const msg = erroredAssistant({
			errorMessage: "generic failure text without status",
			providerError: { status: 429, type: "rate_limit_error", retryAfterMs: 7500 },
		});
		expect(classifyAssistantError(msg)).toEqual({
			kind: "rate_limit",
			retryable: true,
			failoverEligible: true,
			basis: "status",
		});
		const typeOnly = erroredAssistant({
			errorMessage: "generic failure text without status",
			providerError: { type: "overloaded_error" },
		});
		expect(classifyAssistantError(typeOnly)).toEqual({
			kind: "transient_transport",
			retryable: true,
			failoverEligible: true,
			basis: "provider_code",
		});

		const quota429 = erroredAssistant({
			errorMessage: "You exceeded your current quota, please check your plan and billing details.",
			providerError: { status: 429, type: "rate_limit_error" },
		});
		expect(classifyAssistantError(quota429).kind).toBe("quota_exhausted");
		expect(planRetryWait(quota429, { baseDelayMs: 1000 }, 1, undefined, undefined, 60_000)).toBeUndefined();
		expect(isRetryableAssistantError(msg, 128_000)).toBe(true);
		expect(planRetryWait(msg, { baseDelayMs: 1000 }, 1, undefined, undefined, 60_000)).toBe(7500);

		const permanent = erroredAssistant({
			errorMessage: "unexpected failure",
			providerError: { status: 400, type: "invalid_request_error" },
		});
		expect(isRetryableAssistantError(permanent, 128_000)).toBe(false);
	});

	it("tracks per-route cooldowns by failure kind, clamps Retry-After, expires, and clears on success", () => {
		let now = 1_000;
		const tracker = new RouteCooldownTracker(() => now);
		expect(tracker.recordFailure("p/rl", { kind: "rate_limit" }, 500_000)).toBe(RATE_LIMIT_MAX_COOLDOWN_MS);
		expect(tracker.isCoolingDown("p/rl")).toBe(true);
		expect(tracker.recordFailure("p/quota", { kind: "quota_exhausted" })).toBe(QUOTA_COOLDOWN_MS);
		expect(tracker.recordFailure("p/auth", { kind: "auth" })).toBe(AUTH_COOLDOWN_MS);
		expect(tracker.recordFailure("p/503", { kind: "transient_transport" })).toBe(TRANSIENT_COOLDOWN_MS);

		now += TRANSIENT_COOLDOWN_MS + 1;
		expect(tracker.isCoolingDown("p/503")).toBe(false);
		expect(tracker.isCoolingDown("p/quota")).toBe(true);

		tracker.recordSuccess("p/quota");
		expect(tracker.isCoolingDown("p/quota")).toBe(false);
	});

	it("deprioritizes cooling-down failover candidates before falling back to them", async () => {
		const current = fakeModel("anthropic", "m0");
		const m1 = fakeModel("openai", "m1");
		const m2 = fakeModel("google", "m2");
		const models = new Map([
			["openai/m1", m1],
			["google/m2", m2],
		]);
		const switched: Model<Api>[] = [];
		const tracker = new RouteCooldownTracker(() => 10_000);
		tracker.recordFailure("openai/m1", { kind: "quota_exhausted" });

		const picked = await switchFailoverModel(
			{
				model: current,
				modelPinned: false,
				settings: {
					autoFailoverOnQuotaExhaustion: true,
					failoverCandidates: [
						{ provider: "openai", id: "m1" },
						{ provider: "google", id: "m2" },
					],
				},
				refused: new Set(),
				isCoolingDown: (key) => tracker.isCoolingDown(key),
				registry: {
					find: (p, id) => models.get(`${p}/${id}`),
					hasConfiguredAuth: () => true,
				},
				switchTo: async (model) => {
					switched.push(model);
				},
			},
			erroredAssistant({
				provider: "anthropic",
				model: "m0",
				errorMessage: "quota exceeded",
				providerErrorCode: "insufficient_quota",
			}),
		);

		expect(picked?.id).toBe("m2");
		expect(switched.map((m) => m.id)).toEqual(["m2"]);
	});

	it("advances past a candidate whose switchTo throws instead of ending a quota turn prematurely", async () => {
		const current = fakeModel("anthropic", "m0");
		const m1 = fakeModel("openai", "m1");
		const m2 = fakeModel("google", "m2");
		const models = new Map([
			["openai/m1", m1],
			["google/m2", m2],
		]);
		const refused = new Set<string>();
		const picked = await switchFailoverModel(
			{
				model: current,
				modelPinned: false,
				settings: {
					autoFailoverOnQuotaExhaustion: true,
					failoverCandidates: [
						{ provider: "openai", id: "m1" },
						{ provider: "google", id: "m2" },
					],
				},
				refused,
				registry: { find: (p, id) => models.get(`${p}/${id}`), hasConfiguredAuth: () => true },
				switchTo: async (model) => {
					if (model.id === "m1") throw new Error("guard rejected m1");
				},
			},
			erroredAssistant({
				provider: "anthropic",
				model: "m0",
				errorMessage: "quota exceeded",
				providerError: { status: 402 },
			}),
		);
		expect(picked?.id).toBe("m2");
		expect(refused.has("openai/m1")).toBe(true);
	});
});
