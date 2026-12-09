/**
 * Canonical types for OMK's opt-in frontier-model dedicated harness subsystem
 * (`OMK_FRONTIER_HARNESS=1`). Default off to preserve G0 session parity.
 */

export const FRONTIER_HARNESS_ENV = "OMK_FRONTIER_HARNESS";
export const FRONTIER_HARNESS_RUN_LOG = "frontier-harness";
export const FRONTIER_PLAYBOOK_MAX_APPEND_CHARS = 24_000;

export type FrontierEcosystem = "paid-frontier" | "china";

export type FrontierModelTier = "flagship" | "coding" | "reasoning" | "fast";

export const FRONTIER_FAMILIES = [
	"claude",
	"openai-codex",
	"gemini",
	"grok",
	"devin",
	"mistral",
	"deepseek",
	"kimi",
	"glm",
	"qwen",
	"minimax",
	"mimo",
	"seed",
	"stepfun",
] as const;

export type FrontierFamilyId = (typeof FRONTIER_FAMILIES)[number];

export type FrontierIntent = "code" | "debug" | "plan" | "review" | "repo";

export type FrontierEffortLevel = "medium" | "high" | "max";

export interface FrontierModelRef {
	readonly provider: string;
	readonly id: string;
	readonly contextWindow?: number;
}

export interface FrontierPruningPolicy {
	/** Context usage percent [0..100] at or above which eligible older tool results are pruned. */
	readonly pressureThresholdPercent: number;
	/** Number of newest tool results always kept verbatim so the model reads fresh output intact. */
	readonly keepRecentToolResults: number;
	/** Minimum combined Unicode code points across text blocks before pruning applies. */
	readonly minCodePoints: number;
	/** Leading Unicode code points retained from pruned tool output. */
	readonly headCodePoints: number;
	/** Trailing Unicode code points retained from pruned tool output. */
	readonly tailCodePoints: number;
}

export interface FrontierHarnessProfile {
	readonly id: FrontierFamilyId;
	readonly ecosystem: FrontierEcosystem;
	readonly label: string;
	/** Optional `~/.omk/agent/<playbookFilename>` operator overlay loaded when flag is on. */
	readonly playbookFilename: string;
	readonly pruning: FrontierPruningPolicy;
	readonly effortByIntent: Readonly<Record<FrontierIntent, FrontierEffortLevel>>;
	readonly preserveReasoningTurns: boolean;
	readonly cachePrefixSensitive: boolean;
	readonly guidelines: readonly string[];
	/** Existing prompt markers that supersede this family's full guidelines block (idempotency / no duplication). */
	readonly skipFullBlockIfPromptContains?: readonly string[];
	/** Compact single-line runtime notice appended when a sibling preset already injected main guidance. */
	readonly compactRuntimeNote?: string;
}

export interface FrontierProjectionStats {
	readonly family: FrontierFamilyId | null;
	readonly tier?: FrontierModelTier;
	readonly prunedCount: number;
	readonly savedCodePoints: number;
}
