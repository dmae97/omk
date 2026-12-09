import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDurableGoal } from "../src/core/durable-goal.ts";
import { GoalAutonomy } from "../src/core/extensions/builtin/goal-autonomy.ts";
import { GoalAcceptance } from "../src/core/goal-acceptance.ts";
import { decideGoalContinuation } from "../src/core/goal-continuation.ts";
import { detectIdenticalLoop } from "../src/core/identical-loop.ts";
import { resolvePromptPreset } from "../src/core/prompt-preset.ts";
import { applyToolPairRepair } from "../src/core/tool-pair-repair.ts";
import { spillTruncatedOutput } from "../src/core/tools/artifact-spill.ts";

describe("identical loop detector", () => {
	it("warns then hard-stops the same tool+args streak", () => {
		const records = [
			{ toolName: "bash", args: { command: "ls" } },
			{ toolName: "bash", args: { command: "ls" } },
			{ toolName: "bash", args: { command: "ls" } },
		];
		expect(detectIdenticalLoop(records, { warnAfter: 2, stopAfter: 4 })?.kind).toBe("warn");
		expect(
			detectIdenticalLoop([...records, { toolName: "bash", args: { command: "ls" } }], {
				warnAfter: 2,
				stopAfter: 4,
			})?.kind,
		).toBe("stop");
		expect(
			detectIdenticalLoop([...records, { toolName: "read", args: { path: "a" } }], { warnAfter: 2 }),
		).toBeUndefined();
	});

	it("warns then hard-stops a repeating multi-call cycle with the same args", () => {
		const read = { toolName: "read", args: { path: "a.ts" } };
		const test = { toolName: "bash", args: { command: "npm test" } };
		const cycle = (times: number) => Array.from({ length: times }, () => [read, test]).flat();
		expect(detectIdenticalLoop(cycle(2))).toBeUndefined();
		expect(detectIdenticalLoop(cycle(3))).toEqual({
			kind: "warn",
			toolName: "bash",
			count: 3,
			period: 2,
			cycle: ["read", "bash"],
		});
		expect(detectIdenticalLoop(cycle(6))).toMatchObject({ kind: "stop", count: 6, period: 2 });
		expect(detectIdenticalLoop([...cycle(5), read])).toMatchObject({ kind: "warn", count: 5, period: 2 });
		const three = { toolName: "grep", args: { pattern: "x" } };
		expect(detectIdenticalLoop(Array.from({ length: 6 }, () => [read, test, three]).flat())).toMatchObject({
			kind: "stop",
			period: 3,
			cycle: ["read", "bash", "grep"],
		});
	});

	it("does not treat a cycle whose args change as a loop", () => {
		const records = Array.from({ length: 8 }, (_, index) => [
			{ toolName: "edit", args: { path: "a.ts", oldText: `v${index}` } },
			{ toolName: "bash", args: { command: "npm test" } },
		]).flat();
		expect(detectIdenticalLoop(records)).toBeUndefined();
	});
});

describe("tool-pair repair", () => {
	it("repairs actual AgentMessage toolCall and toolResult pairs", () => {
		const repaired = applyToolPairRepair([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "orphan", name: "read", arguments: {} },
					{ type: "text", text: "ok" },
				],
			},
			{ role: "toolResult", toolCallId: "ghost", content: [{ type: "text", text: "ghost" }] },
			{ role: "assistant", content: [{ type: "toolCall", id: "paired", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "paired", content: [{ type: "text", text: "result" }] },
		]);
		expect(repaired).toEqual([
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			{ role: "assistant", content: [{ type: "toolCall", id: "paired", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "paired", content: [{ type: "text", text: "result" }] },
		]);
	});
});

describe("goal continuation", () => {
	it("continues only an active incomplete goal", () => {
		expect(
			decideGoalContinuation({
				status: "active",
				completedRounds: 1,
				maxRounds: 3,
				hasQueuedMessages: false,
			}),
		).toEqual({ continue: true, reason: "active-goal" });
		expect(
			decideGoalContinuation({
				status: "paused",
				completedRounds: 1,
				maxRounds: 3,
				hasQueuedMessages: false,
			}),
		).toEqual({ continue: false, reason: "not-active" });
		expect(
			decideGoalContinuation({
				status: "active",
				completedRounds: 3,
				maxRounds: 3,
				hasQueuedMessages: false,
			}),
		).toEqual({ continue: false, reason: "round-limit" });
	});

	it("stops an autonomous goal after three consecutive rounds without a tool call", () => {
		const input = (idleRounds: number) => ({
			status: "active" as const,
			completedRounds: 2,
			maxRounds: 8,
			hasQueuedMessages: false,
			autonomy: { spentUsd: 0, lastSideEffect: "ok" as const, scopeChanged: false, nowMs: 0, idleRounds },
		});
		expect(decideGoalContinuation(input(2))).toEqual({ continue: true, reason: "active-goal" });
		expect(decideGoalContinuation(input(3))).toEqual({ continue: false, reason: "no-progress" });
		expect(decideGoalContinuation({ ...input(3), hasQueuedMessages: true })).toEqual({
			continue: true,
			reason: "queued",
		});
	});

	it("counts idle rounds per goal, resets on a tool call, freshAudit, and /goal resume", () => {
		const autonomy = new GoalAutonomy({ appendEntry: () => undefined }, new GoalAcceptance());
		const goal = createDurableGoal({ id: "g", objective: "Ship it", maxRounds: 8, now: "2026-12-04T00:00:00.000Z" });
		const text = [{ role: "assistant", content: [{ type: "text", text: "done" }] }];
		const tool = [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] }];
		const idle = (messages: readonly unknown[]) => autonomy.observe(goal, messages, 0).idleRounds;
		expect([idle(text), idle(text), idle(tool), idle(text)]).toEqual([1, 2, 0, 1]);
		autonomy.freshAudit();
		expect(idle(text)).toBe(1);
		autonomy.resumed(goal);
		expect(idle(text)).toBe(1);
	});
});

describe("prompt presets", () => {
	it.each([
		"gpt-6-astra",
		"openai/gpt-6-astra",
		"openai-codex/gpt-6-astra",
		"openrouter/openai/gpt-6-astra",
		"xai-proxy/gpt-6-astra",
	])("selects the Astra preset for the exact model id in %s", (modelId) => {
		expect(resolvePromptPreset(modelId)?.id).toBe("gpt-6-astra");
	});

	it.each([
		undefined,
		"",
		"gpt-5.6",
		"gpt-6",
		"gpt-6-astra-mini",
		"gpt-6-astra-pro",
		"gpt-6-astra-2026-09-05",
		"custom-gpt-6-astra",
		"gpt-6-astra/gpt-5.6",
		"openai/gpt-6-astra:high",
		"openai/gpt-6-astra\n",
	])("does not apply Astra guidance to nonmatching model %j", (modelId) => {
		expect(resolvePromptPreset(modelId)?.id).not.toBe("gpt-6-astra");
	});

	it("maps current OMK models and ignores unrelated ids", () => {
		expect(resolvePromptPreset("kimi-k2.5")?.id).toBe("kimi");
		expect(resolvePromptPreset("kimi-k3")?.id).toBe("kimi-k3");
		expect(resolvePromptPreset("glm-5.2")?.id).toBe("glm");
		expect(resolvePromptPreset("grok-4.5")?.id).toBe("grok");
		const claudePreset = resolvePromptPreset("claude-sonnet-4-5");
		expect(claudePreset?.id).toBe("claude");
		expect(claudePreset?.guidelines.join(" ")).not.toMatch(/refusal|bypass|safety|harmful|malware/i);
		for (const modelId of ["gemini-2.5-pro", "google/gemini-3-pro", "antigravity/gemini-4-neon"]) {
			const preset = resolvePromptPreset(modelId);
			expect(preset?.id, modelId).toBe("gemini");
			expect(preset?.guidelines.length, modelId).toBeGreaterThanOrEqual(3);
		}
		for (const modelId of ["mygemini-1", "geminid-pro", "unrelated-model"]) {
			expect(resolvePromptPreset(modelId), modelId).toBeUndefined();
		}
	});
});

describe("artifact spill", () => {
	it("uses a private exclusive file without following the requested path", () => {
		const root = mkdtempSync(join(tmpdir(), "omk-spill-test-"));
		const target = join(root, "target.txt");
		const requestedPath = join(root, "requested.txt");
		writeFileSync(target, "sentinel");
		symlinkSync(target, requestedPath);

		let spillDirectory: string | undefined;
		try {
			const spilled = spillTruncatedOutput({
				kind: "read",
				preview: "first line",
				full: "first line\nsecond line\nthird line",
				truncated: true,
				path: requestedPath,
			});
			spillDirectory = dirname(spilled.path);
			expect(spilled.path).not.toBe(requestedPath);
			expect(readFileSync(target, "utf8")).toBe("sentinel");
			expect(readFileSync(spilled.path, "utf8")).toContain("third line");
			expect(statSync(spillDirectory).mode & 0o777).toBe(0o700);
			expect(statSync(spilled.path).mode & 0o777).toBe(0o600);
			expect(spilled.preview).toContain(spilled.path);
		} finally {
			if (spillDirectory) rmSync(spillDirectory, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
});
