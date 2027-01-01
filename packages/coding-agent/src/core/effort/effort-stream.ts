/**
 * Stream wrapper and session telemetry registry for EffortEngineV2.
 *
 * Only `options.reasoning` ever changes; `model`, `context`, `systemPrompt`,
 * `tools`, and `messages` pass through by exact object identity so the KV
 * prompt cache prefix remains byte-identical across effort transitions.
 */

import type { StreamFn } from "omk-agent-core";
import type { ThinkingLevel } from "omk-ai";
import { type LlmCallPhaseFields, setLlmCallPhaseFields } from "../llm-call-run-log.ts";
import type { TodoKind } from "../phase-classifier.ts";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { activeTodoKind } from "../todo-runtime-state.ts";
import {
	computeDifficultyAndSurprise,
	computeShadowPriceLambda,
	EFFORT_V2_MAX_SWITCH_BUDGET,
	effortBandOf,
	resolveDistinctSupportedLadder,
	selectOptimalRung,
	stepEffortHysteresis,
} from "./effort-policy.ts";
import { EffortSignalTracker } from "./effort-signals.ts";
import { getLastEffortV2Snapshot, resetLastEffortV2Snapshot, setLastEffortV2Snapshot } from "./effort-telemetry.ts";
import {
	EFFORT_V2_RUN_LOG,
	type EffortBand,
	type EffortDecisionV2,
	type EffortHysteresisState,
	type EffortTelemetrySnapshot,
} from "./effort-types.ts";

export { getLastEffortV2Snapshot, resetLastEffortV2Snapshot };

export interface EffortV2StreamOptions {
	readonly todoKind?: () => TodoKind | undefined;
	readonly record?: (fields: LlmCallPhaseFields | undefined) => void;
	readonly remainingBudgetFraction?: () => number | undefined;
	readonly isSubagent?: boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

function bandToLegacyGroup(band: EffortBand): "low" | "high" {
	return band === "deep" || band === "peak" ? "high" : "low";
}

function createInitialSnapshot(): {
	calls: number;
	switches: number;
	fastEscalations: number;
	clampedCalls: number;
	lastDecision: EffortDecisionV2 | undefined;
	bandCounts: Record<EffortBand, number>;
} {
	return {
		calls: 0,
		switches: 0,
		fastEscalations: 0,
		clampedCalls: 0,
		lastDecision: undefined,
		bandCounts: { scout: 0, standard: 0, deep: 0, peak: 0 },
	};
}

/** Wrap `inner` with EffortEngineV2 adaptive reasoning effort selection. */
export function createEffortV2StreamFn(inner: StreamFn, options: EffortV2StreamOptions = {}): StreamFn {
	const env = options.env ?? process.env;
	const todoKind = options.todoKind ?? activeTodoKind;
	const record = options.record ?? setLlmCallPhaseFields;
	const tracker = new EffortSignalTracker(options.isSubagent === true);
	const hysteresis: EffortHysteresisState = {
		currentRungIndex: -1,
		streak: 0,
		streakDirection: "none",
		switchCount: 0,
		switchBudget: EFFORT_V2_MAX_SWITCH_BUDGET,
		turnsSinceSwitch: 0,
	};
	const stats = createInitialSnapshot();

	const snapshot = (): EffortTelemetrySnapshot => ({
		calls: stats.calls,
		switches: stats.switches,
		fastEscalations: stats.fastEscalations,
		clampedCalls: stats.clampedCalls,
		lastDecision: stats.lastDecision,
		bandCounts: { ...stats.bandCounts },
	});

	return (model, context, streamOptions) => {
		if (!context.tools || context.tools.length === 0) {
			record(undefined);
			return inner(model, context, streamOptions);
		}
		const ceiling = streamOptions?.reasoning;
		const ladder = resolveDistinctSupportedLadder(model, ceiling);
		const signals = tracker.observe(model, context, todoKind(), options.remainingBudgetFraction?.());

		if (!signals || ladder.length === 0) {
			stats.calls += 1;
			stats.clampedCalls += 1;
			setLastEffortV2Snapshot(snapshot());
			record(undefined);
			return inner(model, context, streamOptions);
		}

		const ceilingIdx = ladder.length - 1;
		if (hysteresis.currentRungIndex < 0 || hysteresis.currentRungIndex > ceilingIdx) {
			hysteresis.currentRungIndex = Math.min(ceilingIdx, Math.max(0, Math.floor(ceilingIdx * 0.6)));
			hysteresis.streak = 0;
			hysteresis.streakDirection = "none";
		}

		const prevLevel = ladder[hysteresis.currentRungIndex];
		const prevBand = effortBandOf(prevLevel);
		const { difficulty, surprise } = computeDifficultyAndSurprise(signals);
		const lambda = computeShadowPriceLambda(
			signals.remainingBudgetFraction,
			signals.phase,
			signals.recentCapRetryCount,
		);
		const safetyFloor: ThinkingLevel | undefined =
			signals.phase === "debug" || signals.phase === "verify" || signals.phase === "plan" ? "medium" : undefined;
		const desiredIdx = selectOptimalRung(ladder, difficulty, lambda, safetyFloor);
		const step = stepEffortHysteresis(hysteresis, desiredIdx, surprise, signals.phase, prevBand);
		const targetLevel = ladder[step.nextRungIndex];
		const targetBand = effortBandOf(targetLevel);
		const unconstrainedIdx = safetyFloor ? selectOptimalRung(ladder, difficulty, lambda) : desiredIdx;
		const lowerClamped = ladder.length <= 1 || (safetyFloor !== undefined && desiredIdx > unconstrainedIdx);

		const decision: EffortDecisionV2 = {
			targetLevel,
			targetBand,
			difficultyScore: Number(difficulty.toFixed(4)),
			surpriseScore: Number(surprise.toFixed(4)),
			shadowPriceLambda: lambda,
			escalatedFast: step.escalatedFast,
			lowerClamped,
			switched: step.switched,
			switchCount: hysteresis.switchCount,
			rungIndex: step.nextRungIndex,
			ceilingIndex: ceilingIdx,
		};

		stats.calls += 1;
		if (step.switched) stats.switches += 1;
		if (step.escalatedFast) stats.fastEscalations += 1;
		if (lowerClamped) stats.clampedCalls += 1;
		stats.bandCounts[targetBand] += 1;
		stats.lastDecision = decision;
		setLastEffortV2Snapshot(snapshot());

		const prevGroup = bandToLegacyGroup(prevBand);
		const nextGroup = bandToLegacyGroup(targetBand);
		record({
			phase: signals.phase ?? null,
			phaseSource: signals.phaseSource ?? null,
			effortGroup: nextGroup,
			effortSwitch: step.switched ? { from: prevGroup, to: nextGroup, n: hysteresis.switchCount } : null,
			lowerClamped,
		});

		if (env[RUN_LOG_DIR_ENV]?.trim()) {
			try {
				appendRunLog(
					EFFORT_V2_RUN_LOG,
					{
						event: "effort_v2",
						phase: signals.phase ?? null,
						targetLevel: targetLevel ?? null,
						targetBand,
						difficulty: decision.difficultyScore,
						surprise: decision.surpriseScore,
						lambda: decision.shadowPriceLambda,
						switched: step.switched,
						escalatedFast: step.escalatedFast,
						lowerClamped,
					},
					{ env: env as NodeJS.ProcessEnv },
				);
			} catch {
				// Logging must never affect provider requests.
			}
		}

		if (targetLevel === undefined || targetLevel === ceiling) return inner(model, context, streamOptions);
		return inner(model, context, { ...streamOptions, reasoning: targetLevel });
	};
}
