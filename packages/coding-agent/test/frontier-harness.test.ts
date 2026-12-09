import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	applySessionOutboundContext,
	COMPACT_MASK_STALE_ENV,
	ObservationMasker,
} from "../src/core/compaction/observation-masking.ts";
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
	resolveEffectiveFrontierPruning,
	resolveFrontierFamily,
	resolveFrontierHarness,
	resolveFrontierModelTier,
} from "../src/core/frontier-harness/index.ts";
import {
	GROK_EFFORTS,
	isGrokEffort,
	isGrokHarnessModel,
	recommendedGrokEffortForIntent,
} from "../src/core/grok-harness.ts";
import { PROMPT_PRESET_IDS, resolvePromptPreset } from "../src/core/prompt-preset.ts";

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

describe("Frontier harness registry and identity resolution (14 families)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("defines complete, valid profiles for all 14 frontier model families (6 paid-frontier + 8 china)", () => {
		expect(FRONTIER_FAMILIES).toHaveLength(14);
		let paidCount = 0;
		let chinaCount = 0;
		for (const family of FRONTIER_FAMILIES) {
			const profile = FRONTIER_HARNESS_PROFILES[family];
			expect(profile.id).toBe(family);
			if (profile.ecosystem === "paid-frontier") paidCount += 1;
			else chinaCount += 1;
			expect(profile.playbookFilename).toMatch(/\.md$/);
			expect(profile.guidelines.length).toBeGreaterThanOrEqual(2);
			expect(profile.pruning.keepRecentToolResults).toBeGreaterThanOrEqual(2);
			expect(profile.pruning.headCodePoints + profile.pruning.tailCodePoints).toBeLessThan(
				profile.pruning.minCodePoints,
			);
			expect(profile.skipFullBlockIfPromptContains?.length).toBeGreaterThanOrEqual(1);
			if (family !== "deepseek") {
				expect(profile.compactRuntimeNote?.length).toBeGreaterThan(20);
			}
		}
		expect(paidCount).toBe(6);
		expect(chinaCount).toBe(8);
		expect(FRONTIER_HARNESS_PROFILES.claude.guidelines.join(" ")).not.toMatch(
			/refusal|bypass|safety|harmful|malware/i,
		);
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
		[{ provider: "amazon-bedrock", id: "us.anthropic.claude-fable-5-2" }, "claude"],
		[{ provider: "amazon-bedrock", id: "global.openai.gpt-6.2-sol" }, "openai-codex"],
		[{ provider: "amazon-bedrock", id: "us-gov.openai.gpt-oss-120b-1:0" }, "openai-codex"],
		[{ provider: "amazon-bedrock", id: "global.xai.grok-4.7" }, "grok"],
		[{ provider: "amazon-bedrock", id: "global.zai.glm-5.3" }, "glm"],
		[{ provider: "amazon-bedrock", id: "moonshotai.kimi-k2.5" }, "kimi"],
		[{ provider: "amazon-bedrock", id: "minimax.minimax-m2.5" }, "minimax"],
		[{ provider: "amazon-bedrock", id: "qwen.qwen3-coder-480b-a35b-v1:0" }, "qwen"],
		[{ provider: "amazon-bedrock", id: "deepseek.v3-v1:0" }, "deepseek"],
		[{ provider: "amazon-bedrock", id: "deepseek.v3.2" }, "deepseek"],
		[{ provider: "openrouter", id: "~anthropic/claude-fable-latest" }, "claude"],
		[{ provider: "openrouter", id: "~openai/gpt-astra-latest" }, "openai-codex"],
		[{ provider: "openrouter", id: "~google/gemini-neon-latest" }, "gemini"],
		[{ provider: "openrouter", id: "~z-ai/glm-flash-latest:tee" }, "glm"],
		[{ provider: "openrouter", id: "~x-ai/grok-latest" }, "grok"],
		[{ provider: "openrouter", id: "~moonshotai/kimi-pro-latest" }, "kimi"],
		[{ provider: "openrouter", id: "~gpt-6.2-astra" }, "openai-codex"],
		[{ provider: "cursor", id: "cursor-grok-4.6-high" }, "grok"],
		[{ provider: "mistral", id: "zai-glm-5-3-flash" }, "glm"],
		[{ provider: "fireworks", id: "accounts/fireworks/models/qwen3p8-max" }, "qwen"],
		[{ provider: "fireworks", id: "accounts/fireworks/routers/kimi-fast-latest" }, "kimi"],
		[{ provider: "fireworks", id: "accounts/fireworks/routers/minimax-latest" }, "minimax"],
		[{ provider: "openrouter", id: "openai/gpt-4.1-mini:batch" }, "openai-codex"],
		[{ provider: "openrouter", id: "openai/gpt-4o" }, "openai-codex"],
		[{ provider: "openrouter", id: "google/gemini-4-argon:batch" }, "gemini"],
		[{ provider: "openrouter", id: "x-ai/grok-build-0.1" }, "grok"],
		[{ provider: "openrouter", id: "qwen/qwen-plus" }, "qwen"],
		[{ provider: "openrouter", id: "qwen/qwen4-max" }, "qwen"],
		[{ provider: "custom", id: "swe-3" }, "devin"],
		[{ provider: "devin", id: "claude-fable-5-1-high" }, "claude"],
		[{ provider: "devin", id: "MODEL_CLAUDE_4_5_OPUS" }, "claude"],
		[{ provider: "devin", id: "MODEL_GOOGLE_GEMINI_3_0_FLASH_HIGH" }, "gemini"],
		[{ provider: "devin", id: "MODEL_GPT_5_2_HIGH" }, "openai-codex"],
		[{ provider: "devin", id: "MODEL_CHAT_GPT_4_1_2025_04_14" }, "openai-codex"],
		[{ provider: "mistral", id: "devstral-2512" }, "mistral"],
		[{ provider: "mistral", id: "codestral-2508" }, "mistral"],
		[{ provider: "mistral", id: "magistral-medium-latest" }, "mistral"],
		[{ provider: "mistral", id: "deepseek-v4-1-flash-1017" }, "deepseek"],
		[{ provider: "amazon-bedrock", id: "mistral.devstral-2-123b" }, "mistral"],
		[{ provider: "amazon-bedrock", id: "mistral.mistral-large-3-675b-instruct" }, "mistral"],
		[{ provider: "openrouter", id: "mistralai/devstral-2512" }, "mistral"],
		[{ provider: "xiaomi", id: "mimo-v2.6-pro" }, "mimo"],
		[{ provider: "openrouter", id: "xiaomi/mimo-v2.6-flash" }, "mimo"],
		[{ provider: "huggingface", id: "XiaomiMiMo/MiMo-V2.6-Pro-RL" }, "mimo"],
		[{ provider: "openrouter", id: "bytedance-seed/seed-2.0-code" }, "seed"],
		[{ provider: "vercel-ai-gateway", id: "bytedance/seed-2.1-turbo" }, "seed"],
		[{ provider: "custom", id: "doubao-seed-2.0-pro" }, "seed"],
		[{ provider: "openrouter", id: "stepfun/step-3.5-flash" }, "stepfun"],
		[{ provider: "together", id: "stepfun-ai/Step-5" }, "stepfun"],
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
		{ provider: "custom", id: "router" },
		{ provider: "custom", id: "best" },
		{ provider: "custom", id: "llama-3-8b" },
		{ provider: "openai", id: "gpt-3.5-turbo-0613" },
		{ provider: "openrouter", id: "openai/gpt-audio" },
		{ provider: "openai", id: "gpt-realtime-2.1" },
		{ provider: "xai", id: "grok-voice-3.0" },
		{ provider: "xai", id: "grok-imagine-fast" },
		{ provider: "google", id: "gemini-nano-banana-2.1" },
		{ provider: "google-vertex", id: "gemini-1.5-pro" },
		{ provider: "mistral", id: "voxtral-small-2507" },
		{ provider: "amazon-bedrock", id: "mistral.voxtral-mini-3b-2507" },
		{ provider: "openrouter", id: "mistralai/voxtral-small-24b-2507" },
		{ provider: "openrouter", id: "upstage/solar-pro4" },
	])("fails closed on anonymous aliases or unknown models: %j", (candidate) => {
		expect(resolveFrontierFamily(candidate)).toBeUndefined();
	});

	it("resolves model tiers and computes tier-aware effective pruning policies", () => {
		expect(resolveFrontierModelTier({ provider: "openai-codex", id: "gpt-5.3-codex" })).toBe("coding");
		expect(resolveFrontierModelTier({ provider: "openrouter", id: "qwen/qwen3-coder-480b" })).toBe("coding");
		expect(resolveFrontierModelTier({ provider: "mistral", id: "devstral-2512" })).toBe("coding");
		expect(resolveFrontierModelTier({ provider: "openrouter", id: "bytedance-seed/seed-2.0-code" })).toBe("coding");
		expect(resolveFrontierModelTier({ provider: "devin", id: "swe-2" })).toBe("coding");
		expect(resolveFrontierModelTier({ provider: "deepseek", id: "deepseek-r1" })).toBe("reasoning");
		expect(resolveFrontierModelTier({ provider: "openrouter", id: "openai/o4-mini" })).toBe("reasoning");
		expect(resolveFrontierModelTier({ provider: "mistral", id: "magistral-medium-latest" })).toBe("reasoning");
		expect(resolveFrontierModelTier({ provider: "google", id: "gemini-3.8-flash-high" })).toBe("fast");
		expect(resolveFrontierModelTier({ provider: "anthropic", id: "claude-haiku-4-5" })).toBe("fast");
		expect(resolveFrontierModelTier({ provider: "openrouter", id: "stepfun/step-3.5-flash" })).toBe("fast");
		expect(resolveFrontierModelTier({ provider: "anthropic", id: "claude-opus-5-5" })).toBe("flagship");

		const qwenProfile = FRONTIER_HARNESS_PROFILES.qwen;
		const codingPruning = resolveEffectiveFrontierPruning(qwenProfile, {
			provider: "openrouter",
			id: "qwen/qwen3-coder-480b",
		});
		expect(codingPruning.keepRecentToolResults).toBe(qwenProfile.pruning.keepRecentToolResults + 1);
		expect(codingPruning.pressureThresholdPercent).toBe(qwenProfile.pruning.pressureThresholdPercent);

		const geminiProfile = FRONTIER_HARNESS_PROFILES.gemini;
		const fastPruning = resolveEffectiveFrontierPruning(geminiProfile, {
			provider: "google",
			id: "gemini-3.8-flash-high",
		});
		expect(fastPruning.pressureThresholdPercent).toBe(geminiProfile.pruning.pressureThresholdPercent - 5);
		expect(fastPruning.minCodePoints).toBe(Math.round(geminiProfile.pruning.minCodePoints * 0.75));
		expect(fastPruning.headCodePoints + fastPruning.tailCodePoints).toBeLessThan(fastPruning.minCodePoints);

		const flagshipPruning = resolveEffectiveFrontierPruning(geminiProfile, {
			provider: "google",
			id: "gemini-3.1-pro",
		});
		expect(flagshipPruning).toBe(geminiProfile.pruning);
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

		// Cache-stable reuse even when pressure drops later, preserving savedCodePoints accounting
		const later = engine.projectContext(messages, gemini, {
			pressurePercent: 20,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(later.messages[0]).toBe(prunedRich);
		expect(later.stats.prunedCount).toBe(1);
		expect(later.stats.savedCodePoints).toBe(geminiAt74.stats.savedCodePoints);
		expect(later.stats.savedCodePoints).toBeGreaterThan(0);

		// Run log carries only counts/metadata, no prompt or file text
		const logLine = JSON.parse(readFileSync(join(runLogDir, "frontier-harness.jsonl"), "utf8").trim());
		expect(logLine).toMatchObject({ event: "frontier_prune", family: "gemini", prunedCount: 1 });
	});

	it("protects compaction kept-tail toolCallIds in FrontierHarnessEngine and reads branch once in applySessionOutboundContext", () => {
		const engine = new FrontierHarnessEngine();
		const openai = { provider: "openai", id: "gpt-5.4", contextWindow: 12_000 };
		const kept = makeToolResult("t-kept", "K".repeat(40_000));
		const disposable = makeToolResult("t-drop", "D".repeat(40_000));
		const recent = [1, 2, 3, 4, 5].map((i) => makeToolResult(`t-r${i}`, "R".repeat(200)));
		const messages: AgentMessage[] = [kept, disposable, ...recent];

		const direct = engine.projectContext(messages, openai, {
			pressurePercent: 95,
			protectedToolCallIds: new Set(["t-kept"]),
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(direct.messages[0]).toBe(kept);
		expect(direct.messages[1]).not.toBe(disposable);
		expect(direct.stats.prunedCount).toBe(1);

		const getBranch = vi.fn(() => [
			{ type: "message", id: "e-drop", message: { role: "toolResult", toolCallId: "t-drop" } },
			{ type: "message", id: "e-kept", message: { role: "toolResult", toolCallId: "t-kept" } },
			{ type: "compaction", id: "e-comp", firstKeptEntryId: "e-kept" },
		]);
		const masker = new ObservationMasker();
		const outbound = applySessionOutboundContext(
			masker,
			messages,
			{ getBranch, getSessionId: () => "s-kept" },
			openai,
			{ [COMPACT_MASK_STALE_ENV]: "1", [FRONTIER_HARNESS_ENV]: "1" },
		);
		expect(getBranch).toHaveBeenCalledTimes(1);
		expect(outbound[0]).toBe(kept);
		expect(outbound[1]).not.toBe(disposable);
	});

	it("resolves GPT-6.2 Astra/Sol variants including Bedrock prefixes and dedupes with formatFrontierHarnessPrompt", () => {
		for (const id of [
			"gpt-6-astra",
			"gpt-6.2-astra",
			"gpt-6.2-sol",
			"gpt-6.2-astra-pro",
			"gpt-6.2-sol-pro",
			"openai/gpt-6.2-astra",
			"openrouter/openai/gpt-6.2-sol-pro",
			"openai.gpt-6.2-astra",
			"global.openai.gpt-6.2-sol",
			"amazon-bedrock/us.openai.gpt-6.2-astra",
		]) {
			const preset = resolvePromptPreset(id);
			expect(preset?.id, id).toBe("gpt-6-astra");
			expect(preset?.guidelines.join(" "), id).toContain(
				"Do not revert, reset, or discard changes you did not make",
			);
		}
		for (const id of ["gpt-6.2-astra-mini", "global.openai.gpt-6-astra-pro", "openai.gpt-6.2-sol:high"]) {
			expect(resolvePromptPreset(id)?.id, id).not.toBe("gpt-6-astra");
		}

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const fakeOmk = {
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
		} as unknown as ExtensionAPI;
		promptPreset(fakeOmk);
		const beforeStart = handlers.get("before_agent_start")!;
		vi.stubEnv(FRONTIER_HARNESS_ENV, "1");

		const out = beforeStart(
			{ systemPrompt: "SYS" },
			{ model: { provider: "amazon-bedrock", id: "global.openai.gpt-6.2-sol" } },
		) as { systemPrompt: string };
		expect(out.systemPrompt).toContain('<model_preset id="gpt-6-astra">');
		expect(out.systemPrompt).toContain('<frontier_harness family="openai-codex">');
		expect(out.systemPrompt).not.toContain("Execute authorized reversible work");
	});

	it("applies tier-aware pruning in FrontierHarnessEngine and separates cache across flagship vs fast tiers", () => {
		const engine = new FrontierHarnessEngine();
		const flagship = { provider: "google", id: "gemini-3.1-pro", contextWindow: 100_000 };
		const fast = { provider: "google", id: "gemini-3.8-flash-high", contextWindow: 100_000 };
		// 9,000 code points: below flagship minCodePoints (10,240), above fast minCodePoints (7,680).
		const medium = makeToolResult("t-mid", "M".repeat(9_000));
		const recent = [1, 2, 3, 4].map((i) => makeToolResult(`t-r${i}`, "R".repeat(100)));
		const messages: AgentMessage[] = [medium, ...recent];

		// At 68% pressure: flagship threshold is 72% (untouched); fast threshold is 67% and minCodePoints is 7,680 (pruned).
		const flagshipRes = engine.projectContext(messages, flagship, {
			pressurePercent: 68,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(flagshipRes.messages).toBe(messages);
		expect(flagshipRes.stats.tier).toBe("flagship");

		const fastRes = engine.projectContext(messages, fast, {
			pressurePercent: 68,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(fastRes.messages).not.toBe(messages);
		expect(fastRes.stats.tier).toBe("fast");
		expect(fastRes.stats.prunedCount).toBe(1);

		// Switching back to flagship at 68% does not reuse the fast-tier cached projection.
		const backToFlagship = engine.projectContext(messages, flagship, {
			pressurePercent: 68,
			env: { [FRONTIER_HARNESS_ENV]: "1" },
		});
		expect(backToFlagship.messages).toBe(messages);
	});

	it("resolves all 14 default-on presets, enforces DeepSeek/audio exclusions, and dedupes with frontier_harness", () => {
		expect(PROMPT_PRESET_IDS).toHaveLength(14);
		const cases: ReadonlyArray<readonly [string, { provider: string; id: string }, string, string]> = [
			["claude", { provider: "anthropic", id: "claude-sonnet-4-5" }, "claude", "claude"],
			["claude", { provider: "anthropic", id: "fable-5" }, "claude", "claude"],
			["claude", { provider: "devin", id: "MODEL_CLAUDE_4_5_OPUS" }, "claude", "claude"],
			["gemini", { provider: "google", id: "gemini-3.1-pro" }, "gemini", "gemini"],
			["gemini", { provider: "devin", id: "MODEL_GOOGLE_GEMINI_3_0_FLASH_HIGH" }, "gemini", "gemini"],
			["grok", { provider: "xai", id: "grok-4.7" }, "grok", "grok"],
			["grok", { provider: "cursor", id: "cursor-grok-4.6-high" }, "grok", "grok"],
			["devin", { provider: "devin", id: "swe-2" }, "devin", "devin"],
			["mistral", { provider: "mistral", id: "devstral-2512" }, "mistral", "mistral"],
			["mistral", { provider: "amazon-bedrock", id: "mistral.devstral-2-123b" }, "mistral", "mistral"],
			["gpt-6-astra", { provider: "openai", id: "gpt-6.2-astra" }, "gpt-6-astra", "openai-codex"],
			["kimi", { provider: "moonshot", id: "kimi-k2.5" }, "kimi", "kimi"],
			["kimi-k3", { provider: "kimi-coding", id: "k3.1-pro" }, "kimi-k3", "kimi"],
			["glm", { provider: "mistral", id: "zai-glm-5-3-flash" }, "glm", "glm"],
			["qwen", { provider: "openrouter", id: "qwen/qwen3-coder-480b" }, "qwen", "qwen"],
			["minimax", { provider: "minimax", id: "minimax-m2.5" }, "minimax", "minimax"],
			["mimo", { provider: "xiaomi", id: "mimo-v2.6-pro" }, "mimo", "mimo"],
			["seed", { provider: "openrouter", id: "bytedance-seed/seed-2.0-code" }, "seed", "seed"],
			["stepfun", { provider: "openrouter", id: "stepfun/step-5" }, "stepfun", "stepfun"],
		];

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const fakeOmk = {
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
		} as unknown as ExtensionAPI;
		promptPreset(fakeOmk);
		const beforeStart = handlers.get("before_agent_start")!;
		vi.stubEnv(FRONTIER_HARNESS_ENV, "1");

		const seenPresetIds = new Set<string>();
		for (const [_label, model, expectedPresetId, expectedFamily] of cases) {
			const preset = resolvePromptPreset(`${model.provider}/${model.id}`);
			expect(preset?.id, `${model.provider}/${model.id}`).toBe(expectedPresetId);
			seenPresetIds.add(expectedPresetId);

			const res = beforeStart({ systemPrompt: "SYS" }, { model }) as { systemPrompt: string };
			expect(res.systemPrompt).toContain(`<model_preset id="${expectedPresetId}">`);
			expect(res.systemPrompt).toContain(`<frontier_harness family="${expectedFamily}">`);
			const frontierSlice = res.systemPrompt.slice(
				res.systemPrompt.indexOf(`<frontier_harness family="${expectedFamily}">`),
			);
			const bulletLines = frontierSlice.split("\n").filter((line) => line.startsWith("- "));
			expect(bulletLines, expectedFamily).toHaveLength(1);
		}
		expect(seenPresetIds.size).toBe(14);

		for (const excluded of [
			"DeepSeek-R1-Distill-Qwen-32B",
			"deepseek/deepseek-v4-pro",
			"mistral/deepseek-v4-1-flash-1017",
			"mistral/voxtral-small-2507",
			"xai/grok-voice-3.0",
			"xai/grok-imagine-fast",
			"google/gemini-nano-banana-2.1",
			"openai/gpt-audio",
			"openai/gpt-realtime-2.1",
			"openai/gpt-5.4",
			"devin/MODEL_GPT_5_2_HIGH",
			"openrouter/auto",
			"default",
			"router",
			"best",
		]) {
			expect(resolvePromptPreset(excluded), excluded).toBeUndefined();
		}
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
