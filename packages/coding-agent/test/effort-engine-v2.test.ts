import type { StreamFn } from "omk-agent-core";
import {
	type Api,
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	getModel,
	type Model,
	type SimpleStreamOptions,
} from "omk-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	computeDifficultyAndSurprise,
	computeShadowPriceLambda,
	createEffortV2StreamFn,
	getLastEffortV2Snapshot,
	resetLastEffortV2Snapshot,
	resolveAdaptiveEffortMode,
	resolveCompactionEffort,
	resolveDistinctSupportedLadder,
	selectOptimalRung,
	stepEffortHysteresis,
} from "../src/core/effort/index.ts";
import { setLlmCallPhaseFields } from "../src/core/llm-call-run-log.ts";

const TOOLS: Context["tools"] = [
	{ name: "bash", description: "Run shell", parameters: Type.Object({ command: Type.String() }) },
	{ name: "edit", description: "Edit file", parameters: Type.Object({ path: Type.String() }) },
	{ name: "read", description: "Read file", parameters: Type.Object({ path: Type.String() }) },
];

const claudeLike: Model<Api> = {
	...getModel("xai", "grok-4.7"),
	provider: "anthropic",
	id: "claude-opus-5-6",
	reasoning: true,
	thinkingLevelMap: {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	},
};

let seq = 0;
function assistantMsg(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "anthropic",
		model: "claude-opus-5-6",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some((p) => p.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1,
	};
}

function makeConv(prompt = "Fix the race condition in session lock") {
	const messages: Context["messages"] = [{ role: "user", content: prompt, timestamp: 1 }];
	const ctx = (): Context => ({ systemPrompt: "System", messages: [...messages], tools: TOOLS });
	return {
		ctx,
		next(name: string, args: Record<string, unknown>, failed = false): Context {
			const id = `ev2-${++seq}`;
			messages.push(assistantMsg([{ type: "toolCall", id, name, arguments: args }]));
			messages.push({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [{ type: "text", text: failed ? "error: boom" : "ok" }],
				isError: failed,
				timestamp: 2,
			});
			return ctx();
		},
	};
}

function makeRecorder() {
	const opts: Array<SimpleStreamOptions | undefined> = [];
	const models: unknown[] = [];
	const contexts: unknown[] = [];
	const fn: StreamFn = (m, c, o) => {
		models.push(m);
		contexts.push(c);
		opts.push(o);
		const stream = createAssistantMessageEventStream();
		const final = assistantMsg([{ type: "text", text: "ok" }]);
		queueMicrotask(() => {
			stream.push({ type: "done", reason: "stop", message: final });
			stream.end(final);
		});
		return stream;
	};
	return { fn, opts, models, contexts };
}

afterEach(() => {
	setLlmCallPhaseFields(undefined);
	resetLastEffortV2Snapshot();
});

describe("EffortEngineV2 policy, monotonicity, and stream wrapper", () => {
	it("resolves engine modes and compaction low-effort clamp", () => {
		expect(resolveAdaptiveEffortMode({})).toBe("v1");
		expect(resolveAdaptiveEffortMode({ OMK_EFFORT_ENGINE: "v2" })).toBe("v2");
		expect(resolveAdaptiveEffortMode({ OMK_EFFORT_ENGINE: "off" })).toBe("off");
		expect(resolveAdaptiveEffortMode({ OMK_ADAPTIVE_EFFORT: "0", OMK_EFFORT_ENGINE: "v2" })).toBe("off");
		expect(resolveCompactionEffort("max", {})).toBe("max");
		expect(resolveCompactionEffort("max", { OMK_COMPACT_LOW_EFFORT: "1" })).toBe("low");
		expect(resolveCompactionEffort("minimal", { OMK_COMPACT_LOW_EFFORT: "1" })).toBe("minimal");
		expect(resolveCompactionEffort(undefined, { OMK_COMPACT_LOW_EFFORT: "1" })).toBeUndefined();
	});

	it("preserves monotonic utility response to difficulty and budget shadow price", () => {
		const ladder = resolveDistinctSupportedLadder(claudeLike, "max");
		expect(ladder).toEqual(["low", "medium", "high", "xhigh", "max"]);

		const lowIdx = selectOptimalRung(ladder, 0.15, 0);
		const midIdx = selectOptimalRung(ladder, 0.5, 0);
		const highIdx = selectOptimalRung(ladder, 0.9, 0);
		expect(lowIdx).toBeLessThanOrEqual(midIdx);
		expect(midIdx).toBeLessThanOrEqual(highIdx);

		const lambdaAbundant = computeShadowPriceLambda(0.8, "edit", 0);
		const lambdaTight = computeShadowPriceLambda(0.1, "edit", 0);
		const lambdaTightDebug = computeShadowPriceLambda(0.1, "debug", 0);
		expect(lambdaAbundant).toBe(0);
		expect(lambdaTight).toBeGreaterThan(lambdaTightDebug);
		expect(selectOptimalRung(ladder, 0.8, lambdaTight)).toBeLessThanOrEqual(
			selectOptimalRung(ladder, 0.8, lambdaAbundant),
		);

		const exploreSignals = {
			phase: "explore" as const,
			phaseSource: "tool" as const,
			taskClass: "simple-edit" as const,
			taskConfidenceBand: "high" as const,
			errorStreak: 0,
			recentErrorRate: 0,
			sameKeyFailure: false,
			editThrashCount: 0,
			distinctEditedFiles: 0,
			parallelToolFanout: 1,
			contextPressureRatio: 0.2,
			remainingBudgetFraction: 0.9,
			recentCapRetryCount: 0,
			family: "claude" as const,
			isSubagent: false,
		};
		const debugSignals = {
			...exploreSignals,
			phase: "debug" as const,
			taskClass: "debug" as const,
			errorStreak: 2,
			recentErrorRate: 0.6,
			sameKeyFailure: true,
			editThrashCount: 3,
		};
		const e = computeDifficultyAndSurprise(exploreSignals);
		const d = computeDifficultyAndSurprise(debugSignals);
		expect(d.difficulty).toBeGreaterThan(e.difficulty);
		expect(d.surprise).toBeGreaterThan(0.6);
	});

	it("uses asymmetric hysteresis: 1-turn fast escalation on surprise vs conservative de-escalation", () => {
		const state = {
			currentRungIndex: 1,
			streak: 0,
			streakDirection: "none" as const,
			switchCount: 0,
			switchBudget: 6,
			turnsSinceSwitch: 0,
		};
		const up = stepEffortHysteresis(state, 4, 0.5, "debug", "standard");
		expect(up.switched).toBe(true);
		expect(up.escalatedFast).toBe(true);
		expect(up.nextRungIndex).toBe(4);

		// Peak band requires 3 consecutive low turns to step down.
		expect(stepEffortHysteresis(state, 1, 0, "explore", "peak").switched).toBe(false);
		expect(stepEffortHysteresis(state, 1, 0, "explore", "peak").switched).toBe(false);
		const down = stepEffortHysteresis(state, 1, 0, "explore", "peak");
		expect(down.switched).toBe(true);
		expect(down.nextRungIndex).toBe(1);
	});

	it("preserves object identity for cache stability, never exceeds ceiling, and bypasses tool-less calls", async () => {
		const rec = makeRecorder();
		const fn = createEffortV2StreamFn(rec.fn, {
			todoKind: () => undefined,
			remainingBudgetFraction: () => 0.9,
			env: {},
		});
		const conv = makeConv("Implement a trivial typo fix");
		const c1 = conv.next("read", { path: "README.md" });
		await (await fn(claudeLike, c1, { reasoning: "high" })).result();
		const c2 = conv.next("bash", { command: "./app run" }, true);
		await (await fn(claudeLike, c2, { reasoning: "high" })).result();
		const c3 = conv.next("bash", { command: "./app run" }, true);
		await (await fn(claudeLike, c3, { reasoning: "high" })).result();

		expect(rec.models[0]).toBe(claudeLike);
		expect(rec.contexts[0]).toBe(c1);
		const order = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
		for (const o of rec.opts) {
			expect(order.indexOf(o?.reasoning as string)).toBeLessThanOrEqual(order.indexOf("high"));
		}

		// Tool-less compaction/summary call passes through untouched.
		const summaryOpts: SimpleStreamOptions = { reasoning: "low" };
		await (await fn(claudeLike, { systemPrompt: "Sum", messages: [] }, summaryOpts)).result();
		expect(rec.opts.at(-1)).toBe(summaryOpts);

		const snap = getLastEffortV2Snapshot();
		expect(snap?.calls).toBe(3);
		expect(snap?.fastEscalations).toBeGreaterThanOrEqual(1);
	});

	it("clamps safety floor to highest supported rung when floor exceeds ladder ceiling and survives NaN inputs", () => {
		expect(selectOptimalRung(["minimal", "low"], 0.1, 0.9, "high")).toBe(1);
		const nanIdx = selectOptimalRung(
			["minimal", "low", "medium", "high"],
			Number.NaN,
			Number.POSITIVE_INFINITY,
			"medium",
		);
		expect(nanIdx).toBeGreaterThanOrEqual(2);
	});

	it("grants emergency escalation when switch budget is exhausted and surprise >= 0.55", () => {
		const state = {
			currentRungIndex: 0,
			streak: 0,
			streakDirection: "none" as const,
			switchCount: 6,
			switchBudget: 0,
			turnsSinceSwitch: 0,
		};
		const step = stepEffortHysteresis(state, 3, 0.7, "debug", "scout");
		expect(step.switched).toBe(true);
		expect(step.nextRungIndex).toBe(3);
	});

	it("preserves unmapped standard rungs on partial thinkingLevelMap models", () => {
		const partial: Model<Api> = {
			...claudeLike,
			id: "claude-opus-4-7",
			thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		};
		expect(resolveDistinctSupportedLadder(partial, "high")).toEqual(["minimal", "low", "medium", "high"]);
		expect(resolveDistinctSupportedLadder(partial, "max")).toEqual([
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});
});
