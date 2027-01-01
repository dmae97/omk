import { isEnvFlagOptOut } from "../env-flag.ts";
import { EFFORT_ENGINE_ENV, type EffortEngineMode } from "./effort-types.ts";

export {
	computeDifficultyAndSurprise,
	computeShadowPriceLambda,
	EFFORT_LADDER,
	EFFORT_V2_MAX_SWITCH_BUDGET,
	EFFORT_V2_REFILL_TURNS,
	effortBandOf,
	resolveCompactionEffort,
	resolveDistinctSupportedLadder,
	selectOptimalRung,
	stepEffortHysteresis,
} from "./effort-policy.ts";
export { EffortSignalTracker } from "./effort-signals.ts";
export {
	createEffortV2StreamFn,
	type EffortV2StreamOptions,
	getLastEffortV2Snapshot,
	resetLastEffortV2Snapshot,
} from "./effort-stream.ts";
export {
	COMPACT_LOW_EFFORT_ENV,
	EFFORT_ENGINE_ENV,
	EFFORT_V2_RUN_LOG,
	type EffortBand,
	type EffortDecisionV2,
	type EffortEngineMode,
	type EffortHysteresisState,
	type EffortHysteresisStep,
	type EffortTelemetrySnapshot,
	type EffortTrajectorySignals,
} from "./effort-types.ts";

/**
 * Determine active adaptive effort mode from env flags.
 * - `OMK_ADAPTIVE_EFFORT=0|false|off` or `OMK_EFFORT_ENGINE=off|0` -> `"off"`
 * - `OMK_EFFORT_ENGINE=v2` -> `"v2"`
 * - otherwise -> `"v1"` (Spec 037 default behavior)
 */
export function resolveAdaptiveEffortMode(
	env: Readonly<Record<string, string | undefined>> = process.env,
): EffortEngineMode {
	if (isEnvFlagOptOut(env.OMK_ADAPTIVE_EFFORT)) return "off";
	const engine = env[EFFORT_ENGINE_ENV]?.trim().toLowerCase();
	if (engine === "off" || engine === "0" || engine === "false") return "off";
	if (engine === "v2") return "v2";
	return "v1";
}
