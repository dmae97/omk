/**
 * Curated frontier harness profiles for paid-frontier model families (6 families).
 *
 * Pure data table (`principle-model-the-domain`); I/O-free and side-effect-free.
 */
import type { FrontierHarnessProfile } from "./frontier-harness-types.ts";

export type PaidFrontierFamilyId = "claude" | "openai-codex" | "gemini" | "grok" | "devin" | "mistral";

export const PAID_FRONTIER_HARNESS_PROFILES: Readonly<Record<PaidFrontierFamilyId, FrontierHarnessProfile>> = {
	claude: {
		id: "claude",
		ecosystem: "paid-frontier",
		label: "Claude Frontier Harness",
		playbookFilename: "claude.md",
		pruning: {
			pressureThresholdPercent: 78,
			keepRecentToolResults: 4,
			minCodePoints: 12_288,
			headCodePoints: 4096,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="claude">'],
		compactRuntimeNote:
			"When a [frontier_harness:claude ...] marker omits older tool-result middle lines under context pressure, re-read the exact line range before relying on omitted lines.",
		guidelines: [
			"Batch independent read-only inspections in parallel; read target files before asserting behavior or editing.",
			"Make the smallest complete fix for the root cause without speculative abstractions, compatibility shims, or unrequested refactors.",
			"Verify every non-trivial change against real CLI, build, or test output; state measured results concisely without filler.",
			"When a [frontier_harness:claude ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before relying on omitted lines.",
		],
	},
	"openai-codex": {
		id: "openai-codex",
		ecosystem: "paid-frontier",
		label: "OpenAI / GPT-5·6 / Codex Frontier Harness",
		playbookFilename: "openai.md",
		pruning: {
			pressureThresholdPercent: 78,
			keepRecentToolResults: 4,
			minCodePoints: 12_288,
			headCodePoints: 4096,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "max" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="gpt-6-astra">'],
		compactRuntimeNote:
			"When a [frontier_harness:openai-codex ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before relying on omitted details.",
		guidelines: [
			"Execute authorized reversible work end-to-end instead of stopping at a plan or handing routine commands back to the user.",
			"Batch independent read-only searches, apply surgical edits, grep affected callers, and run focused verification before claiming completion.",
			"Preserve unrelated worktree modifications; never revert or overwrite changes outside the requested scope.",
			"When a [frontier_harness:openai-codex ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before relying on omitted details.",
		],
	},
	gemini: {
		id: "gemini",
		ecosystem: "paid-frontier",
		label: "Google Gemini Frontier Harness",
		playbookFilename: "gemini.md",
		pruning: {
			pressureThresholdPercent: 72,
			keepRecentToolResults: 4,
			minCodePoints: 10_240,
			headCodePoints: 4096,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="gemini">'],
		compactRuntimeNote:
			"When a [frontier_harness:gemini ...] marker omits older tool-result middle lines under context pressure, re-read the needed line range directly.",
		guidelines: [
			"Batch independent read-only calls in parallel and keep reads scoped with line ranges even on 1M-token windows.",
			"Never cite file paths, line numbers, symbols, or command outputs that were not directly observed in this session.",
			"Suppress repetitive progress recaps between tool calls; move directly to the next edit or real verification command.",
			"When a [frontier_harness:gemini ...] marker omits older tool-result middle lines under context pressure, re-read the needed range directly.",
		],
	},
	grok: {
		id: "grok",
		ecosystem: "paid-frontier",
		label: "Grok xAI Frontier Harness",
		playbookFilename: "grok.md",
		pruning: {
			pressureThresholdPercent: 78,
			keepRecentToolResults: 4,
			minCodePoints: 10_240,
			headCodePoints: 4096,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "max" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="grok">'],
		compactRuntimeNote:
			"When a [frontier_harness:grok ...] marker omits older tool-result middle lines under context pressure, re-read the exact range before editing.",
		guidelines: [
			"Deliver complete concrete artifacts directly; never truncate edits with placeholder summaries like 'rest is similar'.",
			"Keep text-chat coding flows separate from Imagine media tools and run the narrowest real test or typecheck after every edit.",
			"Match the user's language in prose while keeping code identifiers and API names verbatim.",
			"When a [frontier_harness:grok ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	devin: {
		id: "devin",
		ecosystem: "paid-frontier",
		label: "Devin SWE Frontier Harness",
		playbookFilename: "devin.md",
		pruning: {
			pressureThresholdPercent: 75,
			keepRecentToolResults: 5,
			minCodePoints: 16_384,
			headCodePoints: 6144,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "max", plan: "high", review: "high", repo: "max" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="devin">'],
		compactRuntimeNote:
			"When a [frontier_harness:devin ...] marker omits older tool-result middle lines under context pressure, re-read the exact range instead of dumping whole files.",
		guidelines: [
			"Treat the 1M context budget as room for targeted repository evidence, never unbounded file dumps.",
			"Reproduce failures before fixing, verify fixes end-to-end across callers, and stay within the medium/high/max effort ladder.",
			"When a [frontier_harness:devin ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
	mistral: {
		id: "mistral",
		ecosystem: "paid-frontier",
		label: "Mistral / Devstral / Codestral Frontier Harness",
		playbookFilename: "mistral.md",
		pruning: {
			pressureThresholdPercent: 76,
			keepRecentToolResults: 4,
			minCodePoints: 10_240,
			headCodePoints: 4096,
			tailCodePoints: 2048,
		},
		effortByIntent: { code: "medium", debug: "high", plan: "high", review: "high", repo: "high" },
		preserveReasoningTurns: true,
		cachePrefixSensitive: true,
		skipFullBlockIfPromptContains: ['<model_preset id="mistral">'],
		compactRuntimeNote:
			"When a [frontier_harness:mistral ...] marker omits older tool-result middle lines under context pressure, re-read the exact line range before patching.",
		guidelines: [
			"Prefer minimal surgical edit patches over whole-file rewrites and inspect existing callers and tests before changing shared signatures.",
			"Emit valid structured JSON tool arguments matching the declared schema; never serialize arrays or objects as escaped strings.",
			"Verify every code change against real focused test, lint, or typecheck output before claiming completion.",
			"When a [frontier_harness:mistral ...] marker omits older tool-result middle lines under context pressure, re-read the exact range.",
		],
	},
};
