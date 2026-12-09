/**
 * Curated frontier harness profiles for Chinese model families (8 families).
 *
 * Pure data table (`principle-model-the-domain`); I/O-free and side-effect-free.
 */
import type { FrontierHarnessProfile } from "./frontier-harness-types.ts";

export type ChinaFrontierFamilyId = "deepseek" | "kimi" | "glm" | "qwen" | "minimax" | "mimo" | "seed" | "stepfun";

export const CHINA_FRONTIER_HARNESS_PROFILES: Readonly<Record<ChinaFrontierFamilyId, FrontierHarnessProfile>> = {
	deepseek: {
		id: "deepseek",
		ecosystem: "china",
		label: "DeepSeek Frontier Harness",
		playbookFilename: "deepseek.md",
		pruning: {
			pressureThresholdPercent: 80,
			keepRecentToolResults: 2,
			minCodePoints: 8192,
			headCodePoints: 4096,
			tailCodePoints: 1024,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "max" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_harness id="deepseek_harness">'],
		guidelines: [
			"Inspect relevant source and tests before editing, make the smallest complete change, and verify with real command output.",
			"Preserve tool-call/result IDs strictly and keep reads scoped; re-read omitted ranges when a pruning marker appears.",
		],
	},
	kimi: {
		id: "kimi",
		ecosystem: "china",
		label: "Kimi / Moonshot Frontier Harness",
		playbookFilename: "kimi.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "max" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="kimi">', '<model_preset id="kimi-k3">'],
		compactRuntimeNote:
			"When a [frontier_harness:kimi ...] marker omits older tool-result middle lines under context pressure, re-read the exact offset/limit range before editing.",
		guidelines: [
			"Keep file reads bounded with offset/limit and prefer focused tool batches with one clear write target per batch.",
			"Preserve exact tool_use/tool_result pairing across turns and run real tests after edits before finalizing.",
			"When a [frontier_harness:kimi ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	glm: {
		id: "glm",
		ecosystem: "china",
		label: "GLM / ZAI Frontier Harness",
		playbookFilename: "glm.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="glm">'],
		compactRuntimeNote:
			"When a [frontier_harness:glm ...] marker omits older tool-result middle lines under context pressure, re-read the exact range without restating prior plans.",
		guidelines: [
			"Emit the next concrete tool call directly without restating the full plan after every tool result.",
			"Emit valid structured JSON tool arguments matching the tool schema and inspect callers before editing shared APIs.",
			"Prove every fix with real test or CLI execution output.",
			"When a [frontier_harness:glm ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	qwen: {
		id: "qwen",
		ecosystem: "china",
		label: "Qwen Coder Frontier Harness",
		playbookFilename: "qwen.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="qwen">'],
		compactRuntimeNote:
			"When a [frontier_harness:qwen ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before applying surgical edits.",
		guidelines: [
			"Prefer minimal surgical edit patches over whole-file rewrites and inspect existing callers before modifying shared code.",
			"Match the user's language in prose while keeping code identifiers and API names verbatim.",
			"Verify every edit against real lint, typecheck, or focused test output before reporting completion.",
			"When a [frontier_harness:qwen ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	minimax: {
		id: "minimax",
		ecosystem: "china",
		label: "MiniMax Frontier Harness",
		playbookFilename: "minimax.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: false,
		skipFullBlockIfPromptContains: ['<model_preset id="minimax">'],
		compactRuntimeNote:
			"When a [frontier_harness:minimax ...] marker omits older tool-result middle lines under context pressure, re-read the exact range rather than guessing omitted lines.",
		guidelines: [
			"Ground every file, symbol, and output claim in directly observed tool contents and command results.",
			"Keep edits scoped to the requested change and confirm behavior with a concrete verification check.",
			"When a [frontier_harness:minimax ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	mimo: {
		id: "mimo",
		ecosystem: "china",
		label: "Xiaomi MiMo Frontier Harness",
		playbookFilename: "mimo.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="mimo">'],
		compactRuntimeNote:
			"When a [frontier_harness:mimo ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before patching.",
		guidelines: [
			"Batch independent read-only inspections in parallel instead of issuing sequential single-file reads.",
			"Prefer minimal surgical edit patches over whole-file rewrites and keep changes strictly scoped.",
			"Prove every change with concrete test, build, or CLI execution output.",
			"When a [frontier_harness:mimo ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	seed: {
		id: "seed",
		ecosystem: "china",
		label: "ByteDance Seed / Doubao Frontier Harness",
		playbookFilename: "seed.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 10_240,
			headCodePoints: 4096,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="seed">'],
		compactRuntimeNote:
			"When a [frontier_harness:seed ...] marker omits older tool-result middle lines under context pressure, re-read the exact offset/limit range before relying on omitted lines.",
		guidelines: [
			"Keep file reads bounded with offset/limit and inspect callers and tests before modifying shared code.",
			"Match the user's language concisely without repetitive progress recaps between tool calls.",
			"Verify every edit with real command or test output before reporting completion.",
			"When a [frontier_harness:seed ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	stepfun: {
		id: "stepfun",
		ecosystem: "china",
		label: "StepFun Step Frontier Harness",
		playbookFilename: "stepfun.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 3,
			minCodePoints: 8192,
			headCodePoints: 3072,
			tailCodePoints: 1536,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="stepfun">'],
		compactRuntimeNote:
			"When a [frontier_harness:stepfun ...] marker omits older tool-result middle lines under context pressure, re-read the exact range directly without extra planning loops.",
		guidelines: [
			"Cut speculative planning loops; batch independent read-only inspections and move directly to the concrete change.",
			"Apply one minimal root-cause edit and verify it immediately with real test or CLI output.",
			"When a [frontier_harness:stepfun ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
};
