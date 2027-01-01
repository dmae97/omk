export {
	type CacheCostGateInput,
	DEFAULT_EXPECTED_REMAINING_TURNS,
	DEFAULT_PRESSURE_OVERRIDE_PERCENT,
	estimateMessageSliceTokens,
	evaluateCacheCostGate,
	findEarliestChangedMessageIndex,
	resolveCacheDiscountRatio,
	selectOptimalPrefixCut,
} from "./cache-cost-gate.ts";
export { EpisodeFolder, type EpisodeFoldOptions, type EpisodeFoldResult } from "./episode-folder.ts";
export { GoalAwareSkimmer, type GoalSkimOptions, type GoalSkimResult, skimTextForGoal } from "./goal-aware-skimmer.ts";
export {
	evaluateHybridCompactionGate,
	type HybridCompactionGateDecision,
	type HybridCompactionGateInput,
	shouldDeferCompactionWithTokenEconomy,
} from "./hybrid-compaction-gate.ts";
export {
	applyEconomy,
	applyTokenEconomyOutbound,
	getLastTokenEconomyTelemetry,
	resetLastTokenEconomyTelemetry,
	TokenEconomyEngine,
	type TokenEconomyProjectOptions,
} from "./pipeline.ts";
export {
	compactUselessLogNoise,
	TrajectoryDietReducer,
	type TrajectoryDietResult,
} from "./trajectory-diet.ts";
export {
	CACHE_COST_GATE_ENV,
	type CacheCostGateDecision,
	type CacheCostGateReason,
	type CachePricingProfile,
	EPISODE_FOLDING_ENV,
	GOAL_AWARE_SKIMMER_ENV,
	isAnyTokenEconomyEnabled,
	isTokenEconomyStageEnabled,
	type ModelCostRates,
	TOKEN_ECONOMY_ENV,
	TOKEN_ECONOMY_RUN_LOG,
	type TokenEconomyModelRef,
	type TokenEconomyStageStats,
	type TokenEconomyTelemetry,
	TRAJECTORY_DIET_ENV,
} from "./types.ts";
