/**
 * Mathematical policy for EffortEngineV2.
 * Fixes safety-floor inversion when floor exceeds ladder ceiling, guards all
 * non-finite inputs, and reserves 1 emergency escalation credit when surprise >= 0.55.
 */
import { type Api, getSupportedThinkingLevels, type Model, type ThinkingLevel } from "omk-ai";
import { FRONTIER_HARNESS_PROFILES } from "../frontier-harness/frontier-harness-profiles.ts";
import type { FrontierIntent } from "../frontier-harness/frontier-harness-types.ts";
import type { Phase } from "../phase-classifier.ts";
import type { TaskClassV4 } from "../reasoning-router-v4-weights.ts";
import {
	COMPACT_LOW_EFFORT_ENV,
	type EffortBand,
	type EffortHysteresisState,
	type EffortHysteresisStep,
	type EffortTrajectorySignals,
} from "./effort-types.ts";

export const EFFORT_LADDER: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export const EFFORT_V2_MAX_SWITCH_BUDGET = 6;
export const EFFORT_V2_REFILL_TURNS = 12;
export const EMERGENCY_SURPRISE_THRESHOLD = 0.55;

const PHASE_PRIOR: Readonly<Record<Phase, number>> = {
	explore: 0.18,
	run: 0.32,
	build: 0.36,
	edit: 0.48,
	verify: 0.72,
	plan: 0.82,
	debug: 0.88,
};
const TASK_CLASS_PRIOR: Readonly<Record<TaskClassV4, number>> = {
	trivial: 0.08,
	"simple-edit": 0.25,
	"code-gen": 0.5,
	refactor: 0.65,
	review: 0.7,
	debug: 0.82,
	plan: 0.86,
};
const FAMILY_LEVEL_PRIOR: Readonly<Record<string, number>> = { medium: 0.42, high: 0.66, max: 0.88 };

function clamp01(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

const LADDER_INDEX: Readonly<Record<string, number>> = {
	minimal: 0,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
	max: 5,
	ultra: 6,
};
const RUNG_COORD: readonly number[] = [0.08, 0.24, 0.44, 0.65, 0.8, 0.92, 1.0];
function ladderIndexOf(level: string): number {
	return Object.hasOwn(LADDER_INDEX, level) ? LADDER_INDEX[level] : -1;
}
function safeNonNeg(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function providerValue(model: Model<Api>, level: ThinkingLevel): string | null {
	const mapped = model.thinkingLevelMap?.[level];
	return mapped === undefined ? level : mapped;
}

export function effortBandOf(level: ThinkingLevel | undefined): EffortBand {
	if (level === "minimal" || level === "low") return "scout";
	if (level === "medium" || level === undefined) return "standard";
	if (level === "high") return "deep";
	return "peak";
}

export function resolveDistinctSupportedLadder(model: Model<Api>, ceiling: ThinkingLevel | undefined): ThinkingLevel[] {
	if (ceiling === undefined) return [];
	const ceilingIdx = ladderIndexOf(ceiling);
	if (ceilingIdx < 0) return [];
	const seen = new Set<string>();
	const ladder: ThinkingLevel[] = [];
	for (const level of getSupportedThinkingLevels(model)) {
		if (level === "off") continue;
		const idx = ladderIndexOf(level);
		if (idx < 0 || idx > ceilingIdx) continue;
		const wire = providerValue(model, level);
		if (typeof wire !== "string" || seen.has(wire)) continue;
		seen.add(wire);
		ladder.push(level);
	}
	return ladder;
}

function intentForPhase(phase: Phase | undefined, taskClass: TaskClassV4 | undefined): FrontierIntent {
	if (phase === "debug") return "debug";
	if (phase === "plan") return "plan";
	if (phase === "explore") return "repo";
	if (taskClass === "debug") return "debug";
	if (taskClass === "plan") return "plan";
	if (taskClass === "review") return "review";
	return "code";
}

export function computeDifficultyAndSurprise(signals: EffortTrajectorySignals): {
	readonly difficulty: number;
	readonly surprise: number;
} {
	const phasePrior = signals.phase ? PHASE_PRIOR[signals.phase] : undefined;
	const taskPrior = signals.taskClass ? TASK_CLASS_PRIOR[signals.taskClass] : undefined;
	let base =
		phasePrior !== undefined && taskPrior !== undefined
			? phasePrior * 0.65 + taskPrior * 0.35
			: (phasePrior ?? taskPrior ?? 0.34);
	if (signals.taskConfidenceBand === "low") base += 0.12;
	if (signals.family && FRONTIER_HARNESS_PROFILES[signals.family]) {
		const intent = intentForPhase(signals.phase, signals.taskClass);
		const familyHint = FAMILY_LEVEL_PRIOR[FRONTIER_HARNESS_PROFILES[signals.family].effortByIntent[intent]];
		if (familyHint !== undefined) base = base * 0.85 + familyHint * 0.15;
	}
	const streak = safeNonNeg(signals.errorStreak);
	const thrash = safeNonNeg(signals.editThrashCount);
	const errRate = clamp01(signals.recentErrorRate);
	let surprise = 0;
	if (signals.sameKeyFailure) surprise += 0.34;
	if (streak >= 2) surprise += 0.3;
	else if (streak >= 1) surprise += 0.18;
	if (thrash >= 3) surprise += 0.26;
	surprise += errRate * 0.16;
	surprise = clamp01(surprise);

	let complexity = 0;
	if (safeNonNeg(signals.distinctEditedFiles) >= 3) complexity += 0.1;
	if (safeNonNeg(signals.parallelToolFanout) >= 4) complexity += 0.06;

	const pressure = clamp01(signals.contextPressureRatio);
	let pressureAdj = 0;
	if (pressure >= 0.7) {
		if (signals.phase === "debug" || signals.phase === "verify" || signals.phase === "plan") pressureAdj = 0.08;
		else if (signals.phase === "explore") pressureAdj = -0.1;
	}
	return { difficulty: clamp01(0.62 * base + 0.38 * surprise + complexity + pressureAdj), surprise };
}

export function computeShadowPriceLambda(
	remainingBudgetFraction: number | undefined,
	phase: Phase | undefined,
	recentCapRetryCount: number,
): number {
	let lambda = 0;
	if (remainingBudgetFraction !== undefined && Number.isFinite(remainingBudgetFraction)) {
		const rem = clamp01(remainingBudgetFraction);
		// Smooth convex dual ascent: gentle above 0.5, steeper as budget depletes
		lambda = rem <= 0.5 ? 1.35 * ((0.5 - rem) / 0.5) ** 1.6 : 0;
		if (phase === "debug" || phase === "verify" || phase === "plan") lambda *= 0.5;
	}
	if (safeNonNeg(recentCapRetryCount) > 0 && phase !== "debug") lambda += 0.35;
	return Number(Math.max(0, lambda).toFixed(4));
}

export function stepEffortHysteresis(
	state: EffortHysteresisState,
	desiredIdx: number,
	surprise: number,
	phase: Phase | undefined,
	currentBand: EffortBand,
): EffortHysteresisStep {
	if (state.switchBudget < EFFORT_V2_MAX_SWITCH_BUDGET) {
		state.turnsSinceSwitch += 1;
		if (state.turnsSinceSwitch >= EFFORT_V2_REFILL_TURNS) {
			state.switchBudget += 1;
			state.turnsSinceSwitch = 0;
		}
	}
	const safeDesired = Number.isFinite(desiredIdx)
		? Math.max(0, Math.trunc(desiredIdx))
		: Math.max(0, state.currentRungIndex);
	if (safeDesired === state.currentRungIndex) {
		state.streak = 0;
		state.streakDirection = "none";
		return { nextRungIndex: state.currentRungIndex, switched: false, escalatedFast: false };
	}
	const safeSurprise = clamp01(surprise);
	const direction = safeDesired > state.currentRungIndex ? "up" : "down";
	if (state.streakDirection === direction) state.streak += 1;
	else {
		state.streakDirection = direction;
		state.streak = 1;
	}

	const emergencyEscalation = direction === "up" && safeSurprise >= EMERGENCY_SURPRISE_THRESHOLD;
	const fastTrigger =
		direction === "up" &&
		(safeSurprise >= 0.25 || safeDesired - state.currentRungIndex >= 2 || phase === "debug" || phase === "plan");
	const needed = direction === "up" ? (fastTrigger ? 1 : 2) : currentBand === "peak" ? 3 : 2;
	const hasCredit = state.switchBudget > 0 || emergencyEscalation;

	if (state.streak >= needed && hasCredit) {
		state.currentRungIndex = safeDesired;
		state.streak = 0;
		state.streakDirection = "none";
		state.switchCount += 1;
		if (state.switchBudget > 0) state.switchBudget -= 1;
		state.turnsSinceSwitch = 0;
		return { nextRungIndex: safeDesired, switched: true, escalatedFast: fastTrigger };
	}
	return { nextRungIndex: state.currentRungIndex, switched: false, escalatedFast: false };
}

export function resolveCompactionEffort(
	thinkingLevel: ThinkingLevel | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): ThinkingLevel | undefined {
	const raw = env[COMPACT_LOW_EFFORT_ENV]?.trim().toLowerCase();
	if (raw !== "1" && raw !== "true" && raw !== "on" && raw !== "yes") return thinkingLevel;
	if (!thinkingLevel || thinkingLevel === "minimal" || thinkingLevel === "low") return thinkingLevel;
	return "low";
}

/** Select optimal supported rung via concave quadratic utility over canonical difficulty coordinates. */
export function selectOptimalRung(
	ladder: readonly ThinkingLevel[],
	difficulty: number,
	lambda: number,
	safetyFloorLevel?: ThinkingLevel,
): number {
	const len = ladder.length;
	if (len <= 1) return 0;
	const d = Number.isFinite(difficulty) ? (difficulty < 0 ? 0 : difficulty > 1 ? 1 : difficulty) : 0;
	const lamW = Number.isFinite(lambda) && lambda > 0 ? 0.18 * lambda : 0;
	const floorLadderIdx = safetyFloorLevel ? ladderIndexOf(safetyFloorLevel) : -1;

	let bestIdx = -1;
	let bestUtility = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < len; i++) {
		const levelIdx = ladderIndexOf(ladder[i]);
		if (levelIdx < 0 || (floorLadderIdx >= 0 && levelIdx < floorLadderIdx)) continue;
		const r = RUNG_COORD[levelIdx];
		const diff = r - d;
		const utility = -(diff * diff) - lamW * r * r;
		if (utility > bestUtility) {
			bestUtility = utility;
			bestIdx = i;
		}
	}
	return bestIdx >= 0 ? bestIdx : len - 1;
}
