/**
 * Independent Node oracle recorder for K1 retry rules and cost calculation.
 * Runs the real Node implementations with synthetic inputs and zero network calls.
 */
import {
	calculateCost,
	getModelPricingStatus,
	isCostComparableForRouting,
	resolveComparableCostUsd,
} from "../../packages/ai/src/models.ts";
import type { Api, AssistantMessage, Model, ModelPricingStatus, StopReason, Usage } from "../../packages/ai/src/types.ts";
import { computeProviderRetryDelay } from "../../packages/ai/src/utils/provider-retry-delay.ts";
import { isRetryableAssistantError } from "../../packages/ai/src/utils/retry.ts";
import { retryBackoffDelayMs } from "../../packages/ai/src/utils/retry-backoff.ts";

const NOW_MS = Date.UTC(2026, 11, 21, 0, 0, 0);

type EncodedNumber = number | "NaN" | "Infinity" | "-Infinity";

function decodeNumber(v: EncodedNumber): number {
	if (v === "NaN") return Number.NaN;
	if (v === "Infinity") return Number.POSITIVE_INFINITY;
	if (v === "-Infinity") return Number.NEGATIVE_INFINITY;
	return v;
}

interface DelayInput {
	id: string;
	headers: [string, string][];
	retryIndex: number;
	maxRetryDelayMs?: number;
	errorMessage: string;
	randomValue: number;
}

const delayInputs: DelayInput[] = [
	{ id: "ms-int", headers: [["retry-after-ms", "250"]], retryIndex: 0, errorMessage: "rate limit", randomValue: 0 },
	{ id: "ms-decimal", headers: [["Retry-After-Ms", "12.5"]], retryIndex: 0, errorMessage: "rate limit", randomValue: 0 },
	{ id: "ms-zero", headers: [["retry-after-ms", "0"]], retryIndex: 0, errorMessage: "rate limit", randomValue: 0 },
	{ id: "ms-whitespace", headers: [["retry-after-ms", " 450 "]], retryIndex: 0, errorMessage: "rate limit", randomValue: 0 },
	{ id: "ms-invalid-neg", headers: [["retry-after-ms", "-5"]], retryIndex: 1, errorMessage: "err", randomValue: 0.5 },
	{ id: "ms-invalid-text", headers: [["retry-after-ms", "abc"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "ms-invalid-suffix", headers: [["retry-after-ms", "10ms"]], retryIndex: 0, errorMessage: "err", randomValue: 0.5 },
	{ id: "sec-int", headers: [["retry-after", "2"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "sec-decimal", headers: [["Retry-After", "0.5"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "sec-zero", headers: [["retry-after", "0"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "sec-precedence", headers: [["retry-after-ms", "120"], ["retry-after", "9"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "sec-cap-err", headers: [["retry-after", "120"]], retryIndex: 0, errorMessage: "Too Many Requests", randomValue: 0 },
	{ id: "sec-cap-disabled", headers: [["retry-after", "120"]], retryIndex: 0, maxRetryDelayMs: 0, errorMessage: "Too Many Requests", randomValue: 0 },
	{ id: "sec-custom-cap-err", headers: [["retry-after", "15"]], retryIndex: 0, maxRetryDelayMs: 10000, errorMessage: "429", randomValue: 0 },
	{ id: "sec-exact-cap", headers: [["retry-after", "60"]], retryIndex: 0, errorMessage: "429", randomValue: 0 },
	{ id: "date-imf-future", headers: [["retry-after", "Mon, 21 Dec 2026 00:00:12 GMT"]], retryIndex: 0, errorMessage: "429", randomValue: 0 },
	{ id: "date-imf-past", headers: [["retry-after", "Sun, 20 Dec 2026 23:59:50 GMT"]], retryIndex: 0, errorMessage: "429", randomValue: 0 },
	{ id: "date-imf-over-cap", headers: [["retry-after", "Mon, 21 Dec 2026 00:01:30 GMT"]], retryIndex: 0, errorMessage: "slow down", randomValue: 0 },
	{ id: "date-rfc850-future", headers: [["retry-after", "Monday, 21-Dec-26 00:00:05 GMT"]], retryIndex: 0, errorMessage: "429", randomValue: 0 },
	{ id: "date-asctime-future", headers: [["retry-after", "Mon Dec 21 00:00:07 2026"]], retryIndex: 0, errorMessage: "429", randomValue: 0 },
	{ id: "date-malformed-num-suffix", headers: [["retry-after", "123abc"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "date-malformed-negative", headers: [["retry-after", "-10"]], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "jitter-0-0", headers: [], retryIndex: 0, errorMessage: "err", randomValue: 0 },
	{ id: "jitter-1-0.5", headers: [], retryIndex: 1, errorMessage: "err", randomValue: 0.5 },
	{ id: "jitter-2-0.99", headers: [], retryIndex: 2, errorMessage: "err", randomValue: 0.99 },
	{ id: "jitter-4-0", headers: [], retryIndex: 4, errorMessage: "err", randomValue: 0 },
	{ id: "jitter-5-0.5", headers: [], retryIndex: 5, errorMessage: "err", randomValue: 0.5 },
	{ id: "jitter-10-0.25", headers: [], retryIndex: 10, errorMessage: "err", randomValue: 0.25 },
	{ id: "invalid-retry-index", headers: [], retryIndex: -1, errorMessage: "err", randomValue: 0 },
	{ id: "invalid-random-one", headers: [], retryIndex: 0, errorMessage: "err", randomValue: 1 },
	{ id: "invalid-cap-negative", headers: [], retryIndex: 0, maxRetryDelayMs: -1, errorMessage: "err", randomValue: 0 },
];

const delayCases = delayInputs.map((input) => {
	const headers = input.headers.length > 0 ? new Headers(input.headers) : undefined;
	try {
		const okMs = computeProviderRetryDelay(
			headers,
			input.retryIndex,
			input.maxRetryDelayMs,
			input.errorMessage,
			NOW_MS,
			input.randomValue,
		);
		return { ...input, nowMs: NOW_MS, okMs, error: null };
	} catch (err) {
		return { ...input, nowMs: NOW_MS, okMs: null, error: err instanceof Error ? err.message : String(err) };
	}
});

const backoffInputs: { id: string; baseDelayMs: EncodedNumber; attempt: EncodedNumber }[] = [
	{ id: "default-1", baseDelayMs: 2000, attempt: 1 },
	{ id: "default-2", baseDelayMs: 2000, attempt: 2 },
	{ id: "default-5", baseDelayMs: 2000, attempt: 5 },
	{ id: "zero-base", baseDelayMs: 0, attempt: 3 },
	{ id: "neg-base", baseDelayMs: -100, attempt: 2 },
	{ id: "nan-base", baseDelayMs: "NaN", attempt: 2 },
	{ id: "inf-base", baseDelayMs: "Infinity", attempt: 1 },
	{ id: "neg-inf-base", baseDelayMs: "-Infinity", attempt: 1 },
	{ id: "nan-attempt", baseDelayMs: 1000, attempt: "NaN" },
	{ id: "overflow-clamp", baseDelayMs: 2000, attempt: 40 },
];

const backoffCases = backoffInputs.map((input) => ({
	...input,
	delayMs: retryBackoffDelayMs(decodeNumber(input.baseDelayMs), decodeNumber(input.attempt)),
}));

function makeAssistantMessage(stopReason: StopReason, errorMessage: string | undefined): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "faux-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage,
		timestamp: NOW_MS,
	};
}

const errorInputs: { id: string; stopReason: StopReason; errorMessage: string | null }[] = [
	{ id: "stop-ok", stopReason: "stop", errorMessage: "overloaded" },
	{ id: "aborted", stopReason: "aborted", errorMessage: "HTTP 429" },
	{ id: "empty-msg", stopReason: "error", errorMessage: "" },
	{ id: "missing-msg", stopReason: "error", errorMessage: null },
	{ id: "pat-overloaded", stopReason: "error", errorMessage: "server overloaded right now" },
	{ id: "pat-rate-limit", stopReason: "error", errorMessage: "rate_limit hit" },
	{ id: "pat-too-many", stopReason: "error", errorMessage: "Too Many Requests" },
	{ id: "pat-provider-returned", stopReason: "error", errorMessage: "Provider returned an error" },
	{ id: "pat-socket-hang-up", stopReason: "error", errorMessage: "socket hang up" },
	{ id: "pat-message-stop", stopReason: "error", errorMessage: "Anthropic stream ended before message_stop" },
	{ id: "pat-h2-no-resp", stopReason: "error", errorMessage: "http2 request did not get a response" },
	{ id: "pat-retry-delay", stopReason: "error", errorMessage: "Server requested 120s retry delay" },
	{ id: "pat-resource-exhausted", stopReason: "error", errorMessage: "ResourceExhausted" },
	{ id: "pat-upstream-connect", stopReason: "error", errorMessage: "upstream connect failed" },
	{ id: "code-http-429", stopReason: "error", errorMessage: "HTTP 429" },
	{ id: "code-status-503", stopReason: "error", errorMessage: "status code: 503" },
	{ id: "code-520-body", stopReason: "error", errorMessage: "520 status code (no body)" },
	{ id: "code-502-gw", stopReason: "error", errorMessage: "502 Bad Gateway" },
	{ id: "code-error-524", stopReason: "error", errorMessage: "error 524" },
	{ id: "bare-500", stopReason: "error", errorMessage: "saved 500 records" },
	{ id: "bare-5000", stopReason: "error", errorMessage: "maximum is 5000 characters" },
	{ id: "code-400", stopReason: "error", errorMessage: "HTTP 400 Bad Request" },
	{ id: "code-401", stopReason: "error", errorMessage: "401 Unauthorized" },
	{ id: "block-insufficient-quota", stopReason: "error", errorMessage: "HTTP 429 insufficient_quota" },
	{ id: "block-go-limit", stopReason: "error", errorMessage: "429 GoUsageLimitError" },
	{ id: "block-free-usage", stopReason: "error", errorMessage: "FreeUsageLimitError rate_limit" },
	{ id: "block-monthly-limit", stopReason: "error", errorMessage: "Monthly usage limit reached" },
	{ id: "block-balance", stopReason: "error", errorMessage: "429 insufficient balance" },
	{ id: "block-free-limit", stopReason: "error", errorMessage: "free-limit-reached" },
	{ id: "block-purchase", stopReason: "error", errorMessage: "model_requires_purchase" },
	{ id: "block-token-plan", stopReason: "error", errorMessage: "Your token-plan 1-week quota has been exhausted" },
	{ id: "block-billing", stopReason: "error", errorMessage: "HTTP 429 billing error" },
];

const assistantErrorCases = errorInputs.map((input) => ({
	...input,
	retryable: isRetryableAssistantError(makeAssistantMessage(input.stopReason, input.errorMessage ?? undefined)),
}));

interface CostInput {
	id: string;
	modelId: string;
	rates: { input: number; output: number; cacheRead: number; cacheWrite: number };
	pricingStatus?: ModelPricingStatus;
	usage: {
		input: EncodedNumber;
		output: EncodedNumber;
		cacheRead: EncodedNumber;
		cacheWrite: EncodedNumber;
		cacheWrite1h?: EncodedNumber;
	};
}

const costInputs: CostInput[] = [
	{ id: "known-normal", modelId: "faux-paid", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 400 } },
	{ id: "known-zero", modelId: "faux-paid", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
	{ id: "known-fractional", modelId: "faux-frac", rates: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.1875 }, usage: { input: 12345, output: 6789, cacheRead: 4321, cacheWrite: 1111 } },
	{ id: "known-cache-1h", modelId: "faux-paid", rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 300, cacheWrite1h: 120 } },
	{ id: "known-cache-1h-clamped", modelId: "faux-paid", rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 250 } },
	{ id: "known-sanitize-neg-nan", modelId: "faux-paid", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, usage: { input: -10, output: "NaN", cacheRead: "Infinity", cacheWrite: 50, cacheWrite1h: -5 } },
	{ id: "explicit-free-nonzero", modelId: "faux-promo", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, pricingStatus: "free", usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } },
	{ id: "explicit-unknown-nonzero", modelId: "faux-beta", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, pricingStatus: "unknown", usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } },
	{ id: "implicit-unknown-zero", modelId: "unreleased-x", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } },
	{ id: "implicit-free-colon", modelId: "provider/model:free", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } },
	{ id: "implicit-free-dash", modelId: "model-free", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } },
	{ id: "implicit-known-cache-read", modelId: "unreleased-y", rates: { input: 0, output: 0, cacheRead: 0.1, cacheWrite: 0 }, usage: { input: 0, output: 0, cacheRead: 2000, cacheWrite: 0 } },
	{ id: "implicit-known-output-only", modelId: "unreleased-z", rates: { input: 0, output: 1.5, cacheRead: 0, cacheWrite: 0 }, usage: { input: 10, output: 2000, cacheRead: 0, cacheWrite: 0 } },
	{ id: "implicit-known-cache-write", modelId: "unreleased-w", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 2.0 }, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 } },
	{ id: "known-cache-1h-zero-write", modelId: "faux-paid", rates: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }, usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 100 } },
];

const costCases = costInputs.map((input) => {
	const model: Model<Api> = {
		id: input.modelId,
		name: input.modelId,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: input.rates,
		pricingStatus: input.pricingStatus,
		contextWindow: 128000,
		maxTokens: 4096,
	};
	const usage: Usage = {
		input: decodeNumber(input.usage.input),
		output: decodeNumber(input.usage.output),
		cacheRead: decodeNumber(input.usage.cacheRead),
		cacheWrite: decodeNumber(input.usage.cacheWrite),
		cacheWrite1h: input.usage.cacheWrite1h === undefined ? undefined : decodeNumber(input.usage.cacheWrite1h),
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const status = getModelPricingStatus(model);
	const comparable = isCostComparableForRouting(model);
	const cost = calculateCost(model, usage);
	const resolvedUsd = resolveComparableCostUsd(cost) ?? null;
	return { ...input, status, comparable, cost, resolvedUsd };
});

process.stdout.write(
	`${JSON.stringify({
		retry: { schema: "omk.k1-retry.v1", delayCases, backoffCases, assistantErrorCases },
		cost: { schema: "omk.k1-cost.v1", cases: costCases },
	})}\n`,
);
