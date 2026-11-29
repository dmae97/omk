/** Shared types for regularized harness evolution (RRSI, arXiv:2609.24972v3). */

export const STRUCTURAL_HARNESS_COMPONENTS = ["client_tool", "skill", "memory", "subagent"] as const;
export type StructuralHarnessComponent = (typeof STRUCTURAL_HARNESS_COMPONENTS)[number];

export interface RsiEvolutionHistoryEntry {
	readonly generationId: string;
	readonly hypothesisKey: string;
	readonly components: readonly string[];
	readonly accepted: boolean;
	readonly deltaScore: number;
	readonly deltaCostRatio: number;
}

export interface RrsiAnnealConfig {
	readonly minEdits?: number;
	readonly maxEdits?: number;
}

export interface RsiLeakageScreenConfig {
	readonly baselineText?: string;
	readonly forbiddenBenchmarkTokens?: readonly string[];
}

export type RsiLeakageKind = "clean" | "benchmark_leakage" | "inert_change";

export interface RsiLeakageScreenResult {
	readonly passed: boolean;
	readonly kind: RsiLeakageKind;
	readonly matchedTokens: readonly string[];
	readonly reason: string;
}

export interface RrsiWithinBandWeights {
	readonly score: number;
	readonly cost: number;
	readonly novelty: number;
}

export interface RrsiSelectionConfig {
	readonly noiseDelta: number;
	readonly beta0: number;
	readonly beta1: number;
	readonly withinBandWeights?: RrsiWithinBandWeights;
}

export interface RrsiSelectionInput {
	readonly incumbentScore: number;
	readonly candidateScore: number;
	readonly bestObservedScore: number;
	readonly incumbentPolicyTokens: number;
	readonly candidatePolicyTokens: number;
	readonly structuralNovelty: number;
	readonly config: RrsiSelectionConfig;
}

export type RrsiSelectionBranch =
	| "above_noise_admitted"
	| "within_band_admitted"
	| "rejected_invalid_metrics"
	| "rejected_stability_floor"
	| "rejected_cost_budget"
	| "rejected_within_noise_band";

export interface RrsiSelectionVerdict {
	readonly admissible: boolean;
	readonly branch: RrsiSelectionBranch;
	readonly deltaScore: number;
	readonly deltaCostRatio: number;
	readonly allowedCostRatio: number | null;
	readonly withinBandObjective: number | null;
	readonly reason: string;
}

export interface RsiPruningCandidate {
	readonly component: string;
	readonly roundsObserved: number;
	readonly bestDeltaScore: number;
}

export interface RsiRegularizationConfig {
	readonly round: number;
	readonly totalRounds: number;
	readonly minEdits?: number;
	readonly maxEdits?: number;
	readonly stallWindowRounds?: number;
	readonly pruneWindowRounds?: number;
	readonly bestObservedScore?: number;
	readonly forbiddenBenchmarkTokens?: readonly string[];
	readonly rejectFalsifiedHypotheses?: boolean;
	readonly history: readonly RsiEvolutionHistoryEntry[];
	readonly activeComponents: readonly string[];
	readonly selection?: RrsiSelectionConfig;
}

export interface RsiRegularizationReport {
	readonly editBudget: number;
	readonly stalled: boolean;
	readonly structuralNovelty: number;
	readonly falsifiedMatchGenerationId: string | null;
	readonly leakageScreen: RsiLeakageScreenResult;
	readonly selection: RrsiSelectionVerdict | null;
	readonly pruningTargets: readonly RsiPruningCandidate[];
}
