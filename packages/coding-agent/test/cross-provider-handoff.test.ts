import { describe, expect, it } from "vitest";
import {
	buildHandoffContextMessages,
	compileCrossProviderHandoffPacket,
	HANDOFF_PACKET_MAX_TOKENS,
	shouldCompileHandoff,
} from "../src/core/tool-morphing/index.ts";

describe("cross-provider state handoff packet", () => {
	it("detects cross-provider and cross-family transitions accurately", () => {
		expect(
			shouldCompileHandoff(
				{ provider: "zai", id: "glm-5.3-flash" },
				{ provider: "openai-codex", id: "gpt-5.3-codex" },
			),
		).toBe(true);
		expect(
			shouldCompileHandoff(
				{ provider: "anthropic", id: "claude-sonnet-4-6" },
				{ provider: "anthropic", id: "claude-opus-4-6" },
			),
		).toBe(false);
	});

	it("stays strictly below 1,800 tokens and cuts cold-prefill by >85% on large sessions", () => {
		const hugeDiff = Array.from(
			{ length: 120 },
			(_, i) => ` packages/coding-agent/src/file-${i}.ts | 12 ++++++------`,
		).join("\n");
		const hugeStderr = [
			"noise line 1",
			"FAIL test/auth.test.ts",
			"AssertionError: expected 401 to equal 200",
			"  at verifyToken (src/auth.ts:44:12)",
			"  at handleRequest (src/server.ts:89:5)",
			...Array.from({ length: 200 }, (_, i) => `extra verbose log line ${i} ${"x".repeat(80)}`),
		].join("\n");

		const packet = compileCrossProviderHandoffPacket({
			fromModel: { provider: "ollama", id: "qwen2.5-coder:32b" },
			toModel: { provider: "openai-codex", id: "gpt-5.3-codex" },
			goalInvariants: [
				"Pass `npm test -- auth.test.ts` with --lock-tests active",
				"Keep G0 flag-off session hash unchanged",
			],
			gitDiffStat: hugeDiff,
			failedAttemptHashes: Array.from({ length: 25 }, (_, i) => ({
				hash: `deadbeef${String(i).padStart(8, "0")}`,
				summary: `Attempt ${i} retried bearer parsing without trimming trailing newline`,
			})),
			lastVerifyStderr: hugeStderr,
			rawHistoryTokens: 28_000,
		});

		expect(packet.fromFamily).toBe("qwen-deepseek");
		expect(packet.toFamily).toBe("codex");
		expect(packet.estimatedTokens).toBeLessThanOrEqual(HANDOFF_PACKET_MAX_TOKENS);
		expect(packet.prefillSavingsRatio).toBeGreaterThanOrEqual(0.85);
		expect(packet.packetText).toContain("Pass `npm test -- auth.test.ts` with --lock-tests active");
		expect(packet.packetText).toContain("AssertionError: expected 401 to equal 200");

		const messages = buildHandoffContextMessages(packet, "Fix the auth failure.");
		expect(messages).toHaveLength(1);
		expect(messages[0]?.role).toBe("user");
	});
});
