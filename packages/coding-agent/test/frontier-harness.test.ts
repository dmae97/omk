import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySessionOutboundContext, ObservationMasker } from "../src/core/compaction/observation-masking.ts";
import { isDeepSeekHarnessModel } from "../src/core/deepseek-harness.ts";
import promptPreset from "../src/core/extensions/builtin/prompt-preset.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import {
	FRONTIER_FAMILIES,
	FRONTIER_HARNESS_ENV,
	FRONTIER_HARNESS_PROFILES,
	FRONTIER_PLAYBOOK_MAX_APPEND_CHARS,
	FrontierHarnessEngine,
	formatFrontierHarnessPrompt,
	isFrontierHarnessEnabled,
	loadFrontierPlaybookAppend,
	recommendedFrontierEffort,
	resolveFrontierFamily,
	resolveFrontierHarness,
} from "../src/core/frontier-harness/index.ts";
import {
	GROK_EFFORTS,
	isGrokEffort,
	isGrokHarnessModel,
	recommendedGrokEffortForIntent,
} from "../src/core/grok-harness.ts";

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

describe("Frontier harness registry and identity resolution (10 families)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("defines complete, valid profiles for all 10 frontier model families", () => {
		expect(FRONTIER_FAMILIES).toHaveLength(10);
		for (const family of FRONTIER_FAMILIES) {
			const profile = FRONTIER_HARNESS_PROFILES[family];
			expect(profile.id).toBe(family);
			expect(profile.playbookFilename).toMatch(/\.md$/);
			expect(profile.guidelines.length).toBeGreaterThanOrEqual(2);
			expect(profile.pruning.keepRecentToolResults).toBeGreaterThanOrEqual(2);
			expect(profile.pruning.headCodePoints + profile.pruning.tailCodePoints).toBeLessThan(
				profile.pruning.minCodePoints,
			);
		}
	});

	it.each([
		[{ provider: "anthropic", id: "claude-opus-5-5" }, "claude"],
		[{ provider: "openrouter", id: "anthropic/claude-sonnet-4-6" }, "claude"],
		[{ provider: "bedrock", id: "anthropic.claude-opus-4-7-v1:0" }, "claude"],
		[{ provider: "openai", id: "gpt-5.4" }, "openai-codex"],
		[{ provider: "openai-codex", id: "gpt-5.3-codex" }, "openai-codex"],
		[{ provider: "openai", id: "gpt-6-sol" }, "openai-codex"],
		[{ provider: "openrouter", id: "openai/o4-mini" }, "openai-codex"],
		[{ provider: "google", id: "gemini-3.1-pro" }, "gemini"],
		[{ provider: "google-antigravity", id: "gemini-3.8-flash-high" }, "gemini"],
		[{ provider: "openrouter", id: "google/gemini-2.5-pro:free" }, "gemini"],
		[{ provider: "deepseek", id: "deepseek-v4-pro" }, "deepseek"],
		[{ provider: "openrouter", id: "deepseek/deepseek-v4-1-flash-high" }, "deepseek"],
		[{ provider: "custom", id: "DeepSeek-R1-Distill-Qwen-32B" }, "deepseek"],
		[{ provider: "xai", id: "grok-4.7" }, "grok"],
		[{ provider: "openrouter", id: "x-ai/grok-4.5" }, "grok"],
		[{ provider: "devin", id: "swe-2" }, "devin"],
		[{ provider: "moonshot", id: "kimi-k2.7-code" }, "kimi"],
		[{ provider: "opencode-go", id: "kimi-k3-max" }, "kimi"],
		[{ provider: "zai", id: "glm-5.2-max" }, "glm"],
		[{ provider: "openrouter", id: "qwen/qwen3-coder-480b" }, "qwen"],
		[{ provider: "minimax", id: "minimax-m2.5" }, "minimax"],
	] as const)("resolves %j -> %s", (model, expected) => {
		expect(resolveFrontierFamily(model)).toBe(expected);
		expect(resolveFrontierHarness(model)?.id).toBe(expected);
		expect(recommendedFrontierEffort(model, "debug")).toBeDefined();
	});

	it.each([
		undefined,
		{ provider: "openrouter", id: "openrouter/auto" },
		{ provider: "deepseek", id: "deepseek/auto" },
		{ provider: "custom", id: "default" },
		{ provider: "custom", id: "llama-3-8b" },
	])("fails closed on anonymous aliases or unknown models: %j", (candidate) => {
		expect(resolveFrontierFamily(candidate)).toBeUndefined();
	});

	it("stays off by default (G0 parity) and activates only on OMK_FRONTIER_HARNESS=1", () => {
		expect(isFrontierHarnessEnabled({})).toBe(false);
		expect(isFrontierHarnessEnabled({ [FRONTIER_HARNESS_ENV]: "0" })).toBe(false);
		expect(isFrontierHarnessEnabled({ [FRONTIER_HARNESS_ENV]: "1" })).toBe(true);
	});
});

describe("FrontierHarnessEngine prompt assembly, playbooks, and cache-stable pruning", () => {
	const dirs: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("formats idempotent prompt blocks and avoids duplicating deepseek_harness or gpt-6-astra", () => {
		const claude = FRONTIER_HARNESS_PROFILES.claude;
		const once = formatFrontierHarnessPrompt(claude, "BASE");
		expect(once).toContain('<frontier_harness family="claude">');
		expect(formatFrontierHarnessPrompt(claude, once)).toBe(once);

		const dsBase = 'BASE\n\n<model_harness id="deepseek_harness">\n- rule\n</model_harness>';
		expect(formatFrontierHarnessPrompt(FRONTIER_HARNESS_PROFILES.deepseek, dsBase)).toBe(dsBase);

		const astraBase = 'BASE\n\n<model_preset id="gpt-6-astra">\n- rule\n</model_preset>';
		const astraOut = formatFrontierHarnessPrompt(FRONTIER_HARNESS_PROFILES["openai-codex"], astraBase);
		expect(astraOut).toContain('<frontier_harness family="openai-codex">');
		expect(astraOut).not.toContain("Execute authorized reversible work");
	});

	it("prunes older large tool results at family threshold while keeping recent results, errors, images, and surrogates intact", () => {
		const engine = new FrontierHarnessEngine();
		const gemini = { provider: "google", id: "gemini-3.1-pro", contextWindow: 100_000 };
		const claude = { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 100_000 };
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

		const oldRich: ToolResultMessage = {
			...makeToolResult("t1", ""),
			content: [{ type: "text", text: "😀".repeat(6000) }, image, { type: "text", text: "한".repeat(6000) }],
		};
		const oldError = makeToolResult("t2", "E".repeat(20_000), true);
		const recent1 = makeToolResult("t3", "R".repeat(20_000));
		const recent2 = makeToolResult("t4", "R".repeat(20_000));
		const recent3 = makeToolResult("t5", "R".repeat(20_000));
		const recent4 = makeToolResult("t6", "R".repeat(20_000));
		const messages: AgentMessage[] = [oldRich, oldError, recent1, recent2, recent3, recent4];

		// Off by default (G0 parity)
		expect(engine.projectContext(messages, gemini, { pressurePercent: 90, env: {} }).messages).toBe(messages);

		// Gemini threshold is 72%; Claude threshold is 78%
		const claudeAt74 = engine.projectContext(messages, claude, {
			pressurePercent: 74,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(claudeAt74.messages).toBe(messages);

		const runLogDir = mkdtempSync(join(tmpdir(), "omk-frontier-log-"));
		dirs.push(runLogDir);
		const geminiAt74 = engine.projectContext(messages, gemini, {
			pressurePercent: 74,
			sessionId: "sess-1",
			env: { [FRONTIER_HARNESS_ENV]: "1", OMK_RUN_LOG_DIR: runLogDir },
		});
		expect(geminiAt74.stats.family).toBe("gemini");
		expect(geminiAt74.stats.prunedCount).toBe(1);
		expect(geminiAt74.messages[0]).not.toBe(oldRich);
		// Error result and 4 newest tool results remain untouched verbatim
		expect(geminiAt74.messages[1]).toBe(oldError);
		expect(geminiAt74.messages.slice(2)).toEqual([recent1, recent2, recent3, recent4]);

		const prunedRich = geminiAt74.messages[0] as ToolResultMessage;
		expect(prunedRich.content[1]).toBe(image);
		const combined = prunedRich.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
		expect(combined.startsWith("😀".repeat(4096))).toBe(true);
		expect(combined.endsWith("한".repeat(2048))).toBe(true);
		expect(combined).toContain("[frontier_harness:gemini:");
		expect(combined).not.toMatch(/[\uD800-\uDFFF]/u);

		// Cache-stable reuse even when pressure drops later
		const later = engine.projectContext(messages, gemini, {
			pressurePercent: 20,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(later.messages[0]).toBe(prunedRich);

		// Run log carries only counts/metadata, no prompt or file text
		const logLine = JSON.parse(readFileSync(join(runLogDir, "frontier-harness.jsonl"), "utf8").trim());
		expect(logLine).toMatchObject({ event: "frontier_prune", family: "gemini", prunedCount: 1 });
	});

	it("loads per-family operator playbooks capped at 24 KB only when enabled", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "omk-frontier-playbook-"));
		dirs.push(agentDir);
		const claude = { provider: "anthropic", id: "claude-opus-5-5" };
		writeFileSync(join(agentDir, "claude.md"), "X".repeat(FRONTIER_PLAYBOOK_MAX_APPEND_CHARS + 500), "utf8");

		expect(loadFrontierPlaybookAppend(claude, { agentDir, env: {} })).toBeUndefined();
		const loaded = loadFrontierPlaybookAppend(claude, { agentDir, env: { [FRONTIER_HARNESS_ENV]: "1" } });
		expect(loaded).toBeDefined();
		expect(loaded).toContain("claude.md truncated for system prompt");
		expect(loaded!.startsWith("X".repeat(100))).toBe(true);
	});

	it("wires into prompt-preset before_agent_start and applySessionOutboundContext cleanly", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const fakeOmk = {
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
		} as unknown as ExtensionAPI;
		promptPreset(fakeOmk);
		const beforeStart = handlers.get("before_agent_start")!;

		// Flag off: GPT-5.4 has no Astra preset -> undefined (G0 parity)
		vi.stubEnv(FRONTIER_HARNESS_ENV, "0");
		expect(beforeStart({ systemPrompt: "SYS" }, { model: { provider: "openai", id: "gpt-5.4" } })).toBeUndefined();

		// Flag on: GPT-5.4 receives dedicated openai-codex frontier harness
		vi.stubEnv(FRONTIER_HARNESS_ENV, "1");
		const res = beforeStart({ systemPrompt: "SYS" }, { model: { provider: "openai", id: "gpt-5.4" } }) as {
			systemPrompt: string;
		};
		expect(res.systemPrompt).toContain('<frontier_harness family="openai-codex">');

		// Outbound context assembly runs frontier pruning before overflow
		const masker = new ObservationMasker();
		const messages: AgentMessage[] = [
			makeToolResult("t1", "A".repeat(40_000)),
			makeToolResult("t2", "B".repeat(200)),
			makeToolResult("t3", "C".repeat(200)),
			makeToolResult("t4", "D".repeat(200)),
			makeToolResult("t5", "E".repeat(200)),
		];
		const projected = applySessionOutboundContext(
			masker,
			messages,
			{ getBranch: () => [], getSessionId: () => "s1" },
			{ provider: "openai", id: "gpt-5.4", contextWindow: 12_000 },
			{ [FRONTIER_HARNESS_ENV]: "1" },
		);
		expect(projected[0]).not.toBe(messages[0]);
		expect((projected[0] as ToolResultMessage).content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("[frontier_harness:openai-codex:"),
		});
	});
});

describe("Upgraded Grok and DeepSeek harness helpers", () => {
	it("exposes Grok effort ladder, intent recommendations, and gateway recognition", () => {
		expect(GROK_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max"]);
		expect(isGrokEffort("xhigh")).toBe(true);
		expect(isGrokEffort("ultra")).toBe(false);
		expect(recommendedGrokEffortForIntent("debug")).toBe("xhigh");
		expect(recommendedGrokEffortForIntent("code")).toBe("medium");
		expect(isGrokHarnessModel({ provider: "xai", id: "grok-4.7" })).toBe(true);
		expect(isGrokHarnessModel({ provider: "xai", id: "grok-imagine-fast" })).toBe(false);
		expect(isGrokHarnessModel({ provider: "openrouter", id: "x-ai/grok-4.5" })).toBe(true);
		expect(isGrokHarnessModel({ provider: "openrouter", id: "x-ai/auto" })).toBe(false);
	});

	it("continues recognizing DeepSeek V4.1 / V4 Pro variants", () => {
		expect(isDeepSeekHarnessModel({ provider: "openrouter", id: "deepseek/deepseek-v4-1-flash-high" })).toBe(true);
		expect(isDeepSeekHarnessModel({ provider: "deepseek", id: "deepseek-v4-pro-max" })).toBe(true);
	});
});
