/**
 * Domain types and env flags for OMK's paper-backed Token Economy pipeline.
 *
 * Synthesizes:
 * - Context Has a Price (Yang et al., arXiv:2611.22238): cache-aware cost gate
 * - AgentDiet (arXiv:2509.23586, FSE): useless/redundant/expired waste reduction
 * - SWE-Pruner (arXiv:2601.16746): goal-aware structural line skimming
 * - Context-Folding (arXiv:2510.11967) & ACON (arXiv:2510.00615): episode folding
 * - The Complexity Trap (JetBrains, arXiv:2508.21433): hybrid compaction defer gate
 */

import type { FrontierModelRef } from "../frontier-harness/frontier-harness-types.ts";

export const TOKEN_ECONOMY_ENV = "OMK_TOKEN_ECONOMY";
export const CACHE_COST_GATE_ENV = "OMK_CACHE_COST_GATE";
export const GOAL_AWARE_SKIMMER_ENV = "OMK_GOAL_AWARE_SKIMMER";
export const TRAJECTORY_DIET_ENV = "OMK_TRAJECTORY_DIET";
export const EPISODE_FOLDING_ENV = "OMK_EPISODE_FOLDING";
export const TOKEN_ECONOMY_RUN_LOG = "token-economy";

export interface ModelCostRates {
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
}

export interface TokenEconomyModelRef extends FrontierModelRef {
	readonly cost?: ModelCostRates;
}

export interface CachePricingProfile {
	/** Cache read price divided by uncached input price (`c` in Eq. 1). */
	readonly cacheReadRatio: number;
	/** Cache write price divided by uncached input price (`w` in Eq. 1). */
	readonly cacheWriteRatio: number;
	readonly source: "model_cost" | "family_default" | "uncached_fallback";
}

export type CacheCostGateReason =
	| "no_change"
	| "pressure_override"
	| "uncached_provider"
	| "break_even_positive"
	| "cache_miss_exceeds_savings";

export interface CacheCostGateDecision {
	readonly allow: boolean;
	readonly reason: CacheCostGateReason;
	readonly earliestChangedIndex: number;
	readonly tokensSaved: number;
	readonly suffixRecomputeTokens: number;
	readonly missPenalty: number;
	readonly expectedFutureSavings: number;
	readonly pricing: CachePricingProfile;
}

export interface TokenEconomyStageStats {
	readonly dietAnsiLinesFolded: number;
	readonly dietRedundantElided: number;
	readonly dietResolvedErrorsCondensed: number;
	readonly skimmedCount: number;
	readonly skimmedSavedBytes: number;
	readonly foldedEpisodes: number;
	readonly foldedResults: number;
	readonly foldedSavedBytes: number;
}

export interface TokenEconomyTelemetry {
	readonly projections: number;
	readonly gateAllowed: number;
	readonly gateDeferred: number;
	readonly totalTokensSaved: number;
	readonly lastGateReason: CacheCostGateReason | undefined;
	readonly stageTotals: TokenEconomyStageStats;
}

const ON_VALUES = new Set(["1", "true", "on", "yes", "enable", "enabled"]);

export function isFlagOn(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
	const raw = env[key]?.trim().toLowerCase();
	return Boolean(raw && ON_VALUES.has(raw));
}

export function isTokenEconomyStageEnabled(
	env: Readonly<Record<string, string | undefined>>,
	stageEnvKey: string,
): boolean {
	if (env[stageEnvKey]?.trim() === "0") return false;
	return isFlagOn(env, stageEnvKey) || isFlagOn(env, TOKEN_ECONOMY_ENV);
}

export function isAnyTokenEconomyEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return (
		isFlagOn(env, TOKEN_ECONOMY_ENV) ||
		isFlagOn(env, CACHE_COST_GATE_ENV) ||
		isFlagOn(env, GOAL_AWARE_SKIMMER_ENV) ||
		isFlagOn(env, TRAJECTORY_DIET_ENV) ||
		isFlagOn(env, EPISODE_FOLDING_ENV)
	);
}
