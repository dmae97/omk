/**
 * Domain types for EffortEngineV2: multi-turn sequential budget-aware
 * reasoning effort allocation grounded in TAB (arXiv:2604.05164),
 * AdaCompute-LLM (arXiv:2604.14853), and ODAR (active inference routing).
 */

import type { ThinkingLevel } from "omk-ai";
import type { FrontierFamilyId } from "../frontier-harness/frontier-harness-types.ts";
import type { Phase, PhaseSource } from "../phase-classifier.ts";
import type { TaskClassV4 } from "../reasoning-router-v4-weights.ts";

export const EFFORT_ENGINE_ENV = "OMK_EFFORT_ENGINE";
export const COMPACT_LOW_EFFORT_ENV = "OMK_COMPACT_LOW_EFFORT";
export const EFFORT_V2_RUN_LOG = "effort-v2";

export type EffortEngineMode = "off" | "v1" | "v2";
export type EffortBand = "scout" | "standard" | "deep" | "peak";

export interface EffortTrajectorySignals {
	readonly phase: Phase | undefined;
	readonly phaseSource: PhaseSource | undefined;
	readonly taskClass: TaskClassV4 | undefined;
	readonly taskConfidenceBand: "high" | "medium" | "low" | undefined;
	readonly errorStreak: number;
	readonly recentErrorRate: number;
	readonly sameKeyFailure: boolean;
	readonly editThrashCount: number;
	readonly distinctEditedFiles: number;
	readonly parallelToolFanout: number;
	readonly contextPressureRatio: number;
	readonly remainingBudgetFraction: number | undefined;
	readonly recentCapRetryCount: number;
	readonly family: FrontierFamilyId | undefined;
	readonly isSubagent: boolean;
}

export interface EffortDecisionV2 {
	readonly targetLevel: ThinkingLevel | undefined;
	readonly targetBand: EffortBand;
	readonly difficultyScore: number;
	readonly surpriseScore: number;
	readonly shadowPriceLambda: number;
	readonly escalatedFast: boolean;
	readonly lowerClamped: boolean;
	readonly switched: boolean;
	readonly switchCount: number;
	readonly rungIndex: number;
	readonly ceilingIndex: number;
}

export interface EffortTelemetrySnapshot {
	readonly calls: number;
	readonly switches: number;
	readonly fastEscalations: number;
	readonly clampedCalls: number;
	readonly lastDecision: EffortDecisionV2 | undefined;
	readonly bandCounts: Readonly<Record<EffortBand, number>>;
}

export interface EffortHysteresisState {
	currentRungIndex: number;
	streak: number;
	streakDirection: "up" | "down" | "none";
	switchCount: number;
	switchBudget: number;
	turnsSinceSwitch: number;
}

export interface EffortHysteresisStep {
	readonly nextRungIndex: number;
	readonly switched: boolean;
	readonly escalatedFast: boolean;
}
