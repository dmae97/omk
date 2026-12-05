import { describe, expect, it } from "vitest";
import {
	anthropicStopReason,
	openAICompletionStopReason,
	openAIResponseStopReason,
} from "../src/providers/provider-stop-reasons.ts";

describe("anthropicStopReason", () => {
	it.each(["end_turn", "sticky", "pause_turn", "stop_sequence"] as const)("maps %s to stop", (reason) => {
		expect(anthropicStopReason(reason)).toBe("stop");
	});

	it("maps max_tokens to length", () => {
		expect(anthropicStopReason("max_tokens")).toBe("length");
	});

	it("maps tool_use to toolUse", () => {
		expect(anthropicStopReason("tool_use")).toBe("toolUse");
	});

	it.each(["refusal", "sensitive"] as const)("maps %s to error", (reason) => {
		expect(anthropicStopReason(reason)).toBe("error");
	});

	it("throws on an unknown reason", () => {
		expect(() => anthropicStopReason("bogus")).toThrow("Unhandled stop reason: bogus");
	});
});

describe("openAICompletionStopReason", () => {
	it.each([null, "stop", "end"] as const)("maps %s to stop without an error message", (reason) => {
		expect(openAICompletionStopReason(reason)).toEqual({ stopReason: "stop" });
	});

	it("maps length to length", () => {
		expect(openAICompletionStopReason("length")).toEqual({ stopReason: "length" });
	});

	it.each(["function_call", "tool_calls"] as const)("maps %s to toolUse", (reason) => {
		expect(openAICompletionStopReason(reason)).toEqual({ stopReason: "toolUse" });
	});

	it("maps content_filter to error with the provider message", () => {
		expect(openAICompletionStopReason("content_filter")).toEqual({
			stopReason: "error",
			errorMessage: "Provider finish_reason: content_filter",
		});
	});

	it("maps network_error to error with the provider message", () => {
		expect(openAICompletionStopReason("network_error")).toEqual({
			stopReason: "error",
			errorMessage: "Provider finish_reason: network_error",
		});
	});

	it("maps an unknown reason to error without throwing", () => {
		expect(openAICompletionStopReason("weird")).toEqual({
			stopReason: "error",
			errorMessage: "Provider finish_reason: weird",
		});
	});
});

describe("openAIResponseStopReason", () => {
	it.each([undefined, "completed", "in_progress", "queued"] as const)("maps %s to stop", (status) => {
		expect(openAIResponseStopReason(status)).toBe("stop");
	});

	it("maps incomplete to length", () => {
		expect(openAIResponseStopReason("incomplete")).toBe("length");
	});

	it.each(["failed", "cancelled"] as const)("maps %s to error", (status) => {
		expect(openAIResponseStopReason(status)).toBe("error");
	});
});
