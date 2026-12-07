import type { AgentMessage } from "omk-agent-core";
import { describe, expect, it } from "vitest";
import {
	applySessionObservationMasking,
	ObservationMasker,
	OVERFLOW_EMERGENCY_SHED_ENV,
	shedOversizedToolResults,
} from "../src/core/compaction/index.ts";
import { computeJitteredRetryDelayMs, computeRetryDelayMs } from "../src/core/provider-retry.ts";
import { MAX_TIMER_DELAY_MS } from "../src/utils/sleep.ts";

function makeToolResult(id: string, text: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	};
}

describe("OMK_OVERFLOW_EMERGENCY_SHED", () => {
	it("is a zero-allocation no-op when flag is off or below contextWindow (G0 parity)", () => {
		const big = makeToolResult("t1", "x".repeat(40_000));
		const messages: AgentMessage[] = [{ role: "user", content: "check file", timestamp: 1 }, big];
		const disabled = shedOversizedToolResults(messages, 2000, { env: {} });
		expect(disabled.messages).toBe(messages);
		expect(disabled.shedCount).toBe(0);

		const underLimit = shedOversizedToolResults(messages, 50_000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
		});
		expect(underLimit.messages).toBe(messages);
		expect(underLimit.shedCount).toBe(0);
	});

	it("sheds largest tool results first without mutating stored messages or breaking toolCall pairs", () => {
		const smallText = "small-output-keep";
		const hugeText = `HEAD-${"A".repeat(1200)}-${"M".repeat(20_000)}-${"Z".repeat(1200)}-TAIL`;
		const messages: AgentMessage[] = [
			{ role: "user", content: "inspect logs", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "small.txt" } },
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "huge.log" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			makeToolResult("c1", smallText),
			makeToolResult("c2", hugeText),
		];

		const res = shedOversizedToolResults(messages, 2000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			headChars: 256,
			tailChars: 256,
		});
		expect(res.shedCount).toBe(1);
		expect(res.savedChars).toBeGreaterThan(19_000);
		expect(res.messages).toHaveLength(messages.length);
		// Original message is never mutated
		expect((messages[3] as { content: Array<{ text: string }> }).content[0].text).toBe(hugeText);
		// Small toolResult untouched; huge toolResult preserves head + marker + tail + toolCallId
		expect(res.messages[2]).toBe(messages[2]);
		const shedMsg = res.messages[3] as { toolCallId: string; content: Array<{ text: string }> };
		expect(shedMsg.toolCallId).toBe("c2");
		expect(shedMsg.content[0].text.startsWith("HEAD-")).toBe(true);
		expect(shedMsg.content[0].text.endsWith("-TAIL")).toBe(true);
		expect(shedMsg.content[0].text).toContain("[emergency overflow shed: omitted");
	});

	it("runs via applySessionObservationMasking when contextWindow is provided", () => {
		const masker = new ObservationMasker();
		const messages: AgentMessage[] = [
			{ role: "user", content: "go", timestamp: 1 },
			makeToolResult("c1", "Y".repeat(30_000)),
		];
		const out = applySessionObservationMasking(
			masker,
			messages,
			{ getBranch: () => [], getSessionId: () => "s1" },
			{ [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			2000,
		);
		expect(out).not.toBe(messages);
		expect((out[1] as { content: Array<{ text: string }> }).content[0].text).toContain("[emergency overflow shed:");
	});
});

describe("computeJitteredRetryDelayMs", () => {
	it("bounds jitter symmetrically around deterministic backoff and respects zero and MAX_TIMER_DELAY_MS", () => {
		expect(computeJitteredRetryDelayMs(0, 1, false, () => 0.9)).toBe(0);
		expect(computeJitteredRetryDelayMs(2000, 1, false, () => 0, 0.2)).toBe(1600);
		expect(computeJitteredRetryDelayMs(2000, 1, false, () => 0.5, 0.2)).toBe(computeRetryDelayMs(2000, 1, false));
		expect(computeJitteredRetryDelayMs(2000, 1, false, () => 1, 0.2)).toBe(2400);
		expect(computeJitteredRetryDelayMs(2000, 2, false, () => 1, 0.2)).toBe(4800);
		expect(computeJitteredRetryDelayMs(2000, 1, true, () => 0, 0.25)).toBe(300);
		expect(computeJitteredRetryDelayMs(Number.POSITIVE_INFINITY, 1, false, () => 1, 0.5)).toBe(MAX_TIMER_DELAY_MS);
		expect(computeJitteredRetryDelayMs(2000, 1, false, () => Number.NaN, 0.2)).toBe(2000);
	});
});
