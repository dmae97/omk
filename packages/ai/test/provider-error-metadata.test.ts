import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../src/types.ts";
import {
	applyProviderErrorMetadata,
	extractProviderErrorMetadata,
	parseRetryAfterHeadersMs,
} from "../src/utils/provider-error-metadata.ts";

function emptyAssistant(): AssistantMessage {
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
		timestamp: 0,
	};
}

describe("provider error metadata extraction", () => {
	it("extracts status, nested type/code, and Headers retry-after seconds", () => {
		const headers = new Headers({ "Retry-After": "12" });
		const err = {
			status: 429,
			headers,
			error: { type: "rate_limit_error", code: "rate_limit_exceeded" },
		};
		expect(extractProviderErrorMetadata(err)).toEqual({
			status: 429,
			code: "rate_limit_exceeded",
			type: "rate_limit_error",
			retryAfterMs: 12_000,
		});
	});

	it("prefers retry-after-ms and supports HTTP-date Retry-After headers", () => {
		expect(parseRetryAfterHeadersMs({ "Retry-After-Ms": "750", "retry-after": "5" })).toBe(750);
		const now = () => Date.UTC(2026, 0, 1, 0, 0, 0);
		expect(parseRetryAfterHeadersMs({ "Retry-After": "Thu, 01 Jan 2026 00:00:15 GMT" }, now)).toBe(15_000);
		expect(parseRetryAfterHeadersMs({ "Retry-After": "-5" }, now)).toBeUndefined();
	});

	it("attaches metadata to AssistantMessage without clobbering existing providerError fields", () => {
		const output = emptyAssistant();
		output.providerErrorCode = "existing_code";
		output.providerError = { status: 429 };
		applyProviderErrorMetadata(output, {
			status: 503,
			error: { type: "overloaded_error", code: "ignored_code" },
			headers: { "retry-after": "4" },
		});
		expect(output.providerErrorCode).toBe("existing_code");
		expect(output.providerError).toEqual({
			status: 429,
			code: "ignored_code",
			type: "overloaded_error",
			retryAfterMs: 4000,
		});
	});
});
