import type { AgentMessage } from "omk-agent-core";
import type { AssistantMessage, ToolResultMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { shouldDeferThresholdCompaction } from "../src/core/compaction/compaction-headroom.ts";
import {
	compactUselessLogNoise,
	EpisodeFolder,
	evaluateCacheCostGate,
	evaluateHybridCompactionGate,
	GoalAwareSkimmer,
	getLastTokenEconomyTelemetry,
	resetLastTokenEconomyTelemetry,
	resolveCacheDiscountRatio,
	selectOptimalPrefixCut,
	TokenEconomyEngine,
	TrajectoryDietReducer,
} from "../src/core/token-economy/index.ts";

function assistantCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "openai-completions",
		provider: "anthropic",
		model: "claude-opus-5-6",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function toolResult(id: string, toolName: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: 2,
	};
}

afterEach(() => {
	resetLastTokenEconomyTelemetry();
});

describe("paper-backed token economy pipeline", () => {
	it("evaluates CacheCostGate break-even under c=0.1 vs c=1.0 and pressure override", () => {
		const claudeModel = {
			provider: "anthropic",
			id: "claude-opus-5-6",
			contextWindow: 200_000,
			cost: { input: 5, cacheRead: 0.5, cacheWrite: 6.25 },
		};
		expect(resolveCacheDiscountRatio(claudeModel)).toEqual({
			cacheReadRatio: 0.1,
			cacheWriteRatio: 1.25,
			source: "model_cost",
		});

		const big = "x".repeat(4000);
		const orig: AgentMessage[] = [toolResult("t1", "read", big), toolResult("t2", "read", "y".repeat(40_000))];
		const proj: AgentMessage[] = [toolResult("t1", "read", "[small]"), orig[1]];

		// At c=0.1, small early edit invalidating a huge suffix must defer below pressure override.
		const deferred = evaluateCacheCostGate({
			originalMessages: orig,
			projectedMessages: proj,
			model: claudeModel,
			pressurePercent: 20,
			expectedRemainingTurns: 4,
		});
		expect(deferred.allow).toBe(false);
		expect(deferred.reason).toBe("cache_miss_exceeds_savings");

		// Pressure override forces allow.
		const forced = evaluateCacheCostGate({
			originalMessages: orig,
			projectedMessages: proj,
			model: claudeModel,
			pressurePercent: 80,
		});
		expect(forced.allow).toBe(true);
		expect(forced.reason).toBe("pressure_override");

		// Uncached provider (c=1.0) allows reduction immediately.
		const uncached = evaluateCacheCostGate({
			originalMessages: orig,
			projectedMessages: proj,
			model: { provider: "custom", id: "local", cost: { input: 1, cacheRead: 1, cacheWrite: 1 } },
			pressurePercent: 20,
		});
		expect(uncached.allow).toBe(true);
		expect(uncached.reason).toBe("uncached_provider");
	});

	it("TrajectoryDiet strips ANSI, folds similar logs, elides redundant reads, and preserves unresolved errors", () => {
		const noisy = [
			"\x1b[32mINFO\x1b[0m 2026-01-01 00:00:01 Processing item 101",
			"\x1b[32mINFO\x1b[0m 2026-01-01 00:00:02 Processing item 102",
			"\x1b[32mINFO\x1b[0m 2026-01-01 00:00:03 Processing item 103",
			"\x1b[32mINFO\x1b[0m 2026-01-01 00:00:04 Processing item 104",
			"\x1b[32mINFO\x1b[0m 2026-01-01 00:00:05 Processing item 105",
			"progress 10%\rprogress 50%\rprogress 100%",
		].join("\n");
		const cleaned = compactUselessLogNoise(noisy);
		expect(cleaned.text).not.toContain("\x1b[");
		expect(cleaned.text).toContain("folded by agent-diet");
		expect(cleaned.text).toContain("progress 100%");
		expect(cleaned.text).not.toContain("progress 10%");

		const msgs: AgentMessage[] = [
			assistantCall("c1", "bash", { command: "pytest tests/auth.py" }),
			toolResult("c1", "bash", `FAILED tests/auth.py::test_login\n${"trace ".repeat(80)}`, true),
			assistantCall("c2", "bash", { command: "pytest tests/billing.py" }),
			toolResult("c2", "bash", "UNRESOLVED_BILLING_ERROR_SENTINEL", true),
			assistantCall("c3", "grep", { pattern: "token" }),
			toolResult("c3", "grep", "match ".repeat(80)),
			assistantCall("c4", "grep", { pattern: "token" }),
			toolResult("c4", "grep", "match newer"),
			assistantCall("c5", "bash", { command: "pytest tests/auth.py" }),
			toolResult("c5", "bash", "passed"),
			assistantCall("c6", "read", { path: "a.ts" }),
			toolResult("c6", "read", "latest 1"),
			assistantCall("c7", "read", { path: "b.ts" }),
			toolResult("c7", "read", "latest 2"),
			assistantCall("c8", "read", { path: "c.ts" }),
			toolResult("c8", "read", "latest 3"),
		];
		const res = new TrajectoryDietReducer().reduce(msgs, { keepRecent: 3 });
		expect(res.resolvedErrorsCondensed).toBe(1);
		expect(res.redundantElided).toBe(1);
		const unresolved = (res.messages[3] as ToolResultMessage).content[0];
		expect(unresolved.type === "text" ? unresolved.text : "").toBe("UNRESOLVED_BILLING_ERROR_SENTINEL");
		const resolved = (res.messages[1] as ToolResultMessage).content[0];
		expect(resolved.type === "text" ? resolved.text : "").toContain("resolved earlier failure");
	});

	it("GoalAwareSkimmer keeps structural anchors and goal matches with navigable read markers", () => {
		const lines = Array.from({ length: 160 }, (_, idx) => {
			if (idx === 60) return "export function computeTokenSavings(input: number): number {";
			if (idx === 61) return "  return input * 2;";
			return `  const noiseLine${idx} = ${idx}; // filler padding comment text`;
		}).join("\n");
		const msgs: AgentMessage[] = [
			{ role: "user", content: "Fix computeTokenSavings overflow", timestamp: 1 },
			assistantCall("s1", "read", { path: "src/math.ts" }),
			toolResult("s1", "read", lines),
			assistantCall("s2", "read", { path: "x1.ts" }),
			toolResult("s2", "read", "x"),
			assistantCall("s3", "read", { path: "x2.ts" }),
			toolResult("s3", "read", "x"),
			assistantCall("s4", "read", { path: "x3.ts" }),
			toolResult("s4", "read", "x"),
			assistantCall("s5", "read", { path: "x4.ts" }),
			toolResult("s5", "read", "x"),
			assistantCall("s6", "read", { path: "x5.ts" }),
			toolResult("s6", "read", "x"),
			assistantCall("s7", "read", { path: "x6.ts" }),
			toolResult("s7", "read", "x"),
		];
		const res = new GoalAwareSkimmer().skim(msgs, { keepRecent: 3, pollingStep: 4, minChars: 1024 });
		expect(res.skimmedCount).toBe(1);
		expect(res.savedBytes).toBeGreaterThan(1000);
		const skimmedText = ((res.messages[2] as ToolResultMessage).content[0] as { text: string }).text;
		expect(skimmedText).toContain("computeTokenSavings");
		expect(skimmedText).toContain("read(offset=");
	});

	it("EpisodeFolder collapses closed exploration episodes into anchor capsules", () => {
		const body = `export function handler() {}\n${"// filler line content\n".repeat(40)}`;
		const msgs: AgentMessage[] = [
			assistantCall("e1", "read", { path: "a.ts" }),
			toolResult("e1", "read", body),
			assistantCall("e2", "grep", { pattern: "handler" }),
			toolResult("e2", "grep", body),
			assistantCall("e3", "find", { pattern: "*.ts" }),
			toolResult("e3", "find", body),
			assistantCall("e4", "edit", { path: "a.ts" }),
			toolResult("e4", "edit", "edited"),
			assistantCall("e5", "read", { path: "k1.ts" }),
			toolResult("e5", "read", "k1"),
			assistantCall("e6", "read", { path: "k2.ts" }),
			toolResult("e6", "read", "k2"),
			assistantCall("e7", "read", { path: "k3.ts" }),
			toolResult("e7", "read", "k3"),
			assistantCall("e8", "read", { path: "k4.ts" }),
			toolResult("e8", "read", "k4"),
			assistantCall("e9", "read", { path: "k5.ts" }),
			toolResult("e9", "read", "k5"),
		];
		const res = new EpisodeFolder().fold(msgs, { keepRecent: 5, minEpisodeLength: 3 });
		expect(res.foldedEpisodes).toBe(1);
		expect(res.foldedResults).toBe(3);
		const cap = ((res.messages[1] as ToolResultMessage).content[0] as { text: string }).text;
		expect(cap).toContain("[folded episode #1 read(a.ts):");
		expect(cap).toContain("export function handler() {}");
	});

	it("HybridCompactionGate defers summarization when deterministic reduction clears margin", () => {
		const defer = evaluateHybridCompactionGate({
			unmaskedTokens: 150_000,
			projectedTokens: 110_000,
			triggerTokens: 140_000,
			emergency: false,
		});
		expect(defer.deferSummarization).toBe(true);
		expect(defer.savedTokens).toBe(40_000);

		const emerg = evaluateHybridCompactionGate({
			unmaskedTokens: 150_000,
			projectedTokens: 100_000,
			triggerTokens: 140_000,
			emergency: true,
		});
		expect(emerg.deferSummarization).toBe(false);
		expect(emerg.reason).toBe("emergency");
	});

	it("TokenEconomyEngine records telemetry and preserves flag-off identity", () => {
		const engine = new TokenEconomyEngine();
		const msgs: AgentMessage[] = [toolResult("x", "read", "hello")];
		expect(engine.project(msgs, { env: {} })).toBe(msgs);
		expect(getLastTokenEconomyTelemetry()).toBeUndefined();
	});

	it("prevents prefix ping-pong via sticky committed prefix and rejects negative savings", () => {
		const engine = new TokenEconomyEngine();
		const env = {
			OMK_TOKEN_ECONOMY: "1",
			OMK_CACHE_COST_GATE: "1",
			OMK_TRAJECTORY_DIET: "1",
			OMK_GOAL_AWARE_SKIMMER: "1",
			OMK_EPISODE_FOLDING: "1",
		};
		const model = {
			provider: "anthropic",
			id: "claude-opus-4-6",
			contextWindow: 200000,
			cost: { input: 5, cacheRead: 0.5, cacheWrite: 6.25 },
		};
		const msgs: AgentMessage[] = [{ role: "user", content: "optimize cache key lookups", timestamp: 1 }];
		for (let i = 0; i < 10; i++) {
			const id = `tc_${i}`;
			msgs.push(assistantCall(id, "read", { path: `src/f_${i}.ts` }));
			msgs.push(
				toolResult(id, "read", `export function f_${i}() {}\n${"// padding line for cache economy\n".repeat(160)}`),
			);
		}
		const first = engine.project(msgs, { model, env });
		const secondRaw = [
			...msgs,
			assistantCall("tc_last", "bash", { command: "echo ok" }),
			toolResult("tc_last", "bash", "ok"),
		];
		const second = engine.project(secondRaw, { model, env });
		for (let i = 0; i < first.length; i++) {
			if (first[i] !== msgs[i]) expect(second[i]).not.toBe(msgs[i]);
		}
		const negGate = evaluateCacheCostGate({
			originalMessages: [{ role: "user", content: "short", timestamp: 1 }],
			projectedMessages: [
				{ role: "user", content: "a much longer projected message that saves negative tokens", timestamp: 1 },
			],
			model,
		});
		expect(negGate.allow).toBe(false);
		expect(negGate.tokensSaved).toBe(0);
	});

	it("shouldDeferThresholdCompaction respects flag-off, margin, and emergency override", () => {
		const settings = { enabled: true, reserveTokens: 20_000, keepRecentTokens: 20_000, maxUsageRatio: 0.9 };
		expect(shouldDeferThresholdCompaction(185_000, 150_000, 200_000, settings, false, {})).toBe(false);
		expect(
			shouldDeferThresholdCompaction(185_000, 150_000, 200_000, settings, false, { OMK_TOKEN_ECONOMY: "1" }),
		).toBe(true);
		expect(
			shouldDeferThresholdCompaction(185_000, 150_000, 200_000, settings, true, { OMK_TOKEN_ECONOMY: "1" }),
		).toBe(false);
	});

	it("prevents pre-edit grep elision, cross-command bash resolution, episode renumbering, and 0-saving pressure cuts", () => {
		const msgs: AgentMessage[] = [
			assistantCall("b1", "bash", { command: "cd /app && npm test" }),
			toolResult("b1", "bash", `FAIL\n${"trace ".repeat(80)}`, true),
			assistantCall("g1", "grep", { pattern: "foo" }),
			toolResult("g1", "grep", `old match\n${"line ".repeat(80)}`),
			assistantCall("e1", "edit", { path: "a.ts" }),
			toolResult("e1", "edit", "edited"),
			assistantCall("g2", "grep", { pattern: "foo" }),
			toolResult("g2", "grep", "new match"),
			assistantCall("b2", "bash", { command: "cd /app && echo ok" }),
			toolResult("b2", "bash", "ok"),
			assistantCall("k1", "read", { path: "k1.ts" }),
			toolResult("k1", "read", "1"),
			assistantCall("k2", "read", { path: "k2.ts" }),
			toolResult("k2", "read", "2"),
			assistantCall("k3", "read", { path: "k3.ts" }),
			toolResult("k3", "read", "3"),
		];
		const dietRes = new TrajectoryDietReducer().reduce(msgs, { keepRecent: 3 });
		expect(dietRes.resolvedErrorsCondensed).toBe(0);
		expect(dietRes.redundantElided).toBe(0);

		const model = {
			provider: "anthropic",
			id: "claude-opus-4-6",
			contextWindow: 200_000,
			cost: { input: 5, cacheRead: 0.5, cacheWrite: 6.25 },
		};
		const unchangedSameLen = { role: "user" as const, content: "same length!", timestamp: 1 };
		const origCut: AgentMessage[] = [
			{ role: "user", content: "same length?", timestamp: 1 },
			toolResult("big", "read", "x".repeat(4000)),
		];
		const projCut: AgentMessage[] = [unchangedSameLen, toolResult("big", "read", "small")];
		const cut = selectOptimalPrefixCut({
			originalMessages: origCut,
			projectedMessages: projCut,
			model,
			pressurePercent: 90,
		});
		expect(cut.cutIndex).toBe(1);

		const body = `export function keepId() {}\n${"// pad line\n".repeat(60)}`;
		const epMsgs: AgentMessage[] = [
			assistantCall("p1", "read", { path: "p1.ts" }),
			toolResult("p1", "read", body),
			assistantCall("p2", "read", { path: "p2.ts" }),
			toolResult("p2", "read", body),
			assistantCall("p3", "read", { path: "p3.ts" }),
			toolResult("p3", "read", body),
			assistantCall("p4", "edit", { path: "p1.ts" }),
			toolResult("p4", "edit", "ok"),
			assistantCall("q1", "read", { path: "q1.ts" }),
			toolResult("q1", "read", body),
			assistantCall("q2", "read", { path: "q2.ts" }),
			toolResult("q2", "read", body),
			assistantCall("q3", "read", { path: "q3.ts" }),
			toolResult("q3", "read", body),
			assistantCall("q4", "edit", { path: "q1.ts" }),
			toolResult("q4", "edit", "ok"),
			assistantCall("r1", "read", { path: "r1.ts" }),
			toolResult("r1", "read", "1"),
			assistantCall("r2", "read", { path: "r2.ts" }),
			toolResult("r2", "read", "2"),
			assistantCall("r3", "read", { path: "r3.ts" }),
			toolResult("r3", "read", "3"),
			assistantCall("r4", "read", { path: "r4.ts" }),
			toolResult("r4", "read", "4"),
			assistantCall("r5", "read", { path: "r5.ts" }),
			toolResult("r5", "read", "5"),
		];
		const folder = new EpisodeFolder();
		const protectedIds = new Set(["p1"]);
		const firstFold = folder.fold(epMsgs, { keepRecent: 5, minEpisodeLength: 3, protectedToolCallIds: protectedIds });
		const q1First = firstFold.messages[9];
		const secondFold = folder.fold(epMsgs, { keepRecent: 5, minEpisodeLength: 3 });
		expect(secondFold.messages[9]).toBe(q1First);
	});
});
