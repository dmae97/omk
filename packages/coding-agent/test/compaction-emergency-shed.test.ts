import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { describe, expect, it } from "vitest";
import {
	applySessionObservationMasking,
	DEFAULT_HEAD_CHARS,
	DEFAULT_TAIL_CHARS,
	ObservationMasker,
	OVERFLOW_EMERGENCY_SHED_ENV,
	shedOversizedToolResults,
} from "../src/core/compaction/index.ts";
import { computeJitteredRetryDelayMs, computeRetryDelayMs } from "../src/core/provider-retry.ts";
import { MAX_TIMER_DELAY_MS } from "../src/utils/sleep.ts";

function makeToolResult(id: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError,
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

	it("sheds in 3 priority tiers: older non-error -> older error -> newest 2 tool results", () => {
		expect(DEFAULT_HEAD_CHARS).toBe(1024);
		expect(DEFAULT_TAIL_CHARS).toBe(1024);

		const oldOkSmall = makeToolResult("t0", "A".repeat(8_000), false);
		const oldErrHuge = makeToolResult("t1", "E".repeat(20_000), true);
		const oldOkLarge = makeToolResult("t2", "B".repeat(16_000), false);
		const recent1 = makeToolResult("t3", "R".repeat(16_000), false);
		const recent2 = makeToolResult("t4", "S".repeat(16_000), false);
		const messages: AgentMessage[] = [oldOkSmall, oldErrHuge, oldOkLarge, recent1, recent2];
		// Total = 76,000 chars = 19,000 tokens.

		// Target 14,000 tokens (window 18,667 * 0.75): shedding Tier 0 (oldOkLarge + oldOkSmall, ~23k chars saved) suffices;
		// older error (Tier 1) and newest 2 results (Tier 2) stay verbatim.
		const tier0Only = shedOversizedToolResults(messages, 18_667, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			headChars: 256,
			tailChars: 256,
		});
		expect(tier0Only.shedCount).toBe(2);
		expect(tier0Only.messages[0]).not.toBe(oldOkSmall);
		expect(tier0Only.messages[2]).not.toBe(oldOkLarge);
		expect(tier0Only.messages[1]).toBe(oldErrHuge);
		expect(tier0Only.messages[3]).toBe(recent1);
		expect(tier0Only.messages[4]).toBe(recent2);

		// Target 9,000 tokens (window 12,000 * 0.75): Tier 0 + Tier 1 (oldErrHuge) suffice; newest 2 (Tier 2) stay verbatim.
		const tier0And1 = shedOversizedToolResults(messages, 12_000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			headChars: 256,
			tailChars: 256,
		});
		expect(tier0And1.shedCount).toBe(3);
		expect(tier0And1.messages[0]).not.toBe(oldOkSmall);
		expect(tier0And1.messages[1]).not.toBe(oldErrHuge);
		expect(tier0And1.messages[2]).not.toBe(oldOkLarge);
		expect(tier0And1.messages[3]).toBe(recent1);
		expect(tier0And1.messages[4]).toBe(recent2);

		// Target 2,250 tokens (window 3,000 * 0.75): Tiers 0, 1, and 2 must all be shed.
		const allTiers = shedOversizedToolResults(messages, 3_000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			headChars: 256,
			tailChars: 256,
		});
		expect(allTiers.shedCount).toBe(5);
		expect(allTiers.messages[3]).not.toBe(recent1);
		expect(allTiers.messages[4]).not.toBe(recent2);
	});

	it("preserves UTF-16 surrogate pairs and non-text blocks when shedding oversized tool results", () => {
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		const emojiResult: ToolResultMessage = {
			...makeToolResult("t-emoji", ""),
			content: [{ type: "text", text: "😀".repeat(6_000) }, image, { type: "text", text: "한".repeat(6_000) }],
		};
		const res = shedOversizedToolResults([emojiResult], 2_000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
			headChars: 256,
			tailChars: 256,
		});
		expect(res.shedCount).toBe(1);
		const shedMsg = res.messages[0] as ToolResultMessage;
		expect(shedMsg.content[1]).toBe(image);
		const combined = shedMsg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
		expect(combined.startsWith("😀".repeat(256))).toBe(true);
		expect(combined.endsWith("한".repeat(256))).toBe(true);
		expect(combined).toContain("[emergency overflow shed: omitted");
		expect(combined).not.toMatch(/[\uD800-\uDFFF]/u);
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
