import type { Message } from "omk-ai";
import { describe, expect, it } from "vitest";
import { runApexHarnessCommand } from "../src/core/apex-harness-report.ts";
import { collectOptInHarnessFlags } from "../src/core/harness-flag-snapshot.ts";
import { resolveEffectiveHarnessEnv } from "../src/core/harness-profile.ts";
import {
	createSubagentMemoryGuardHook,
	recordMemoryLeakSnapshot,
	resetMemoryLeakSnapshot,
} from "../src/core/memory-leak-detector.ts";
import { createSubagentLoopGuard } from "../src/core/subagent-loop-guard.ts";
import { canonicalJson, isCyclicRun, LruDigestSet } from "../src/core/subagent-loop-patterns.ts";

function assistantToolCall(id: string, name: string, args: Record<string, unknown>): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	};
}

function assistantText(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function toolResult(id: string, name: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

describe("advanced subagent loop guard and harness wiring (Cycle 3)", () => {
	it("detects 3-step and 4-step primitive call/result cycles (rep=3) without shadowing ping-pong", () => {
		const g3 = createSubagentLoopGuard();
		const tri = [
			["read", { path: "a.ts" }, "contents-a"],
			["edit", { path: "a.ts", oldText: "x", newText: "y" }, "edited"],
			["bash", { command: "npm test" }, "fail-1"],
		] as const;
		let stop: ReturnType<typeof g3.observe>;
		for (let rep = 0; rep < 3; rep++) {
			for (let i = 0; i < tri.length; i++) {
				const id = `c3-${rep}-${i}`;
				const [name, args, out] = tri[i]!;
				expect(g3.observe(assistantToolCall(id, name, { ...args }))).toBeUndefined();
				stop = g3.observe(toolResult(id, name, out));
			}
		}
		expect(stop?.rule).toBe("cycle");
		expect(stop?.count).toBe(9);

		const g4 = createSubagentLoopGuard();
		const quad = [...tri, ["grep", { pattern: "foo" }, "hit-1"]] as const;
		for (let rep = 0; rep < 3; rep++) {
			for (let i = 0; i < quad.length; i++) {
				const id = `c4-${rep}-${i}`;
				const [name, args, out] = quad[i]!;
				expect(g4.observe(assistantToolCall(id, name, { ...args }))).toBeUndefined();
				stop = g4.observe(toolResult(id, name, out));
			}
		}
		expect(stop?.rule).toBe("cycle");
		expect(stop?.count).toBe(12);

		// Period-2 ping-pong must NOT fire under period 4 or 6; fractional period must return false.
		const pp = [
			{ id: "1", toolName: "read", args: { p: "a" }, result: "ra" },
			{ id: "2", toolName: "bash", args: { c: "t" }, result: "rt" },
		];
		expect(isCyclicRun([...pp, ...pp, ...pp, ...pp], 4, 2)).toBe(false);
		expect(isCyclicRun([...pp, ...pp, ...pp, ...pp, ...pp, ...pp], 6, 2)).toBe(false);
		expect(isCyclicRun([...pp, ...pp, ...pp], 2.5, 2)).toBe(false);
	});

	it("stops repetitive tool-less monologue on 3rd turn but resets on user message and permits normal answers", () => {
		const guard = createSubagentLoopGuard();
		expect(guard.observe(assistantText("I will inspect the file next."))).toBeUndefined();
		expect(guard.observe(assistantText("  i will inspect the file next! "))).toBeUndefined();
		const stop = guard.observe(assistantText("I will inspect the file next..."));
		expect(stop?.rule).toBe("monologue");
		expect(stop?.count).toBe(3);

		const userTurnGuard = createSubagentLoopGuard();
		const userMsg: Message = { role: "user", content: [{ type: "text", text: "Check again" }], timestamp: 0 };
		for (let i = 0; i < 4; i++) {
			expect(userTurnGuard.observe(userMsg)).toBeUndefined();
			expect(userTurnGuard.observe(assistantText("No changes needed."))).toBeUndefined();
		}

		const legit = createSubagentLoopGuard();
		expect(legit.observe(assistantText("First answer summary."))).toBeUndefined();
		expect(legit.observe(assistantText("Second distinct update."))).toBeUndefined();
		expect(legit.observe(assistantText("Final conclusion."))).toBeUndefined();
	});

	it("handles circular, bigint, undefined, Date/RegExp, and shared DAGs in canonicalJson and bounds LruDigestSet", () => {
		const cyclic: Record<string, unknown> = { a: 1 };
		cyclic.self = cyclic;
		expect(canonicalJson(cyclic)).toContain("__omk_circular__");
		expect(canonicalJson({ x: 1n })).toContain("__omk_bigint__:1");
		expect(canonicalJson({ a: 1, b: undefined })).not.toBe(canonicalJson({ a: 1 }));
		expect(canonicalJson(new Date(1))).not.toBe(canonicalJson(/foo/));

		let deep: Record<string, unknown> = { leaf: true };
		for (let i = 0; i < 25; i++) deep = { child: deep };
		expect(canonicalJson(deep)).toContain("__omk_max_depth__");

		let dag: Record<string, unknown> = { leaf: "x" };
		for (let i = 0; i < 15; i++) dag = { l: dag, r: dag };
		expect(canonicalJson(dag)).toContain("__omk_max_nodes__");

		const lru = new LruDigestSet(512);
		for (let i = 0; i < 2_000; i++) lru.add(`bash:out-${i}`);
		expect(lru.size).toBe(512);
		expect(lru.has("bash:out-0")).toBe(false);
		expect(lru.has("bash:out-1999")).toBe(true);
	});

	it("wires opt-in OMK_SUBAGENT_MEMORY_GUARD and OMK_LEAK_DETECTOR with flag-off parity and /harness memory", () => {
		expect(collectOptInHarnessFlags({})).toBeUndefined();
		expect(createSubagentMemoryGuardHook({}, () => 0)).toBeUndefined();

		const apexEnv = resolveEffectiveHarnessEnv(undefined, { OMK_HARNESS_PROFILE: "apex" });
		expect(apexEnv.OMK_SUBAGENT_MEMORY_GUARD).toBe("1");
		expect(apexEnv.OMK_LEAK_DETECTOR).toBe("1");
		expect(collectOptInHarnessFlags(apexEnv)).toContain("OMK_SUBAGENT_MEMORY_GUARD");
		expect(collectOptInHarnessFlags(apexEnv)).toContain("OMK_LEAK_DETECTOR");

		resetMemoryLeakSnapshot();
		expect(runApexHarnessCommand("memory", "/repo", apexEnv)).toContain("no leak detector samples recorded yet");
		recordMemoryLeakSnapshot({
			severity: "suspect",
			sampleCount: 25,
			troughCount: 5,
			slopeBytesPerSec: 128 * 1024,
			mannKendallZ: 1.95,
			risingTroughSteps: 2,
			handleSlopePerSample: 0.12,
			pageHinkleyScore: 4096,
			etaToLimitMs: 90_000,
			remediation: "hibernate_idle_subagents",
			reason: "rising_trough_or_handle_drift",
		});
		const memText = runApexHarnessCommand("memory", "/repo", apexEnv);
		expect(memText).toContain("severity=suspect");
		expect(memText).toContain("mkZ=1.95");
		expect(memText).toContain("action=hibernate_idle_subagents");
		resetMemoryLeakSnapshot();
	});
});
