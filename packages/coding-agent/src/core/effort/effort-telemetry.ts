/**
 * Lightweight zero-runtime-import telemetry slot for EffortEngineV2.
 * Kept separate from `effort-stream.ts` so `/harness` never loads
 * `phase-classifier.ts` on the cold flag-off path.
 */

import type { EffortTelemetrySnapshot } from "./effort-types.ts";

let lastSessionSnapshot: EffortTelemetrySnapshot | undefined;

export function getLastEffortV2Snapshot(): EffortTelemetrySnapshot | undefined {
	return lastSessionSnapshot;
}

export function setLastEffortV2Snapshot(snapshot: EffortTelemetrySnapshot): void {
	lastSessionSnapshot = snapshot;
}

export function resetLastEffortV2Snapshot(): void {
	lastSessionSnapshot = undefined;
}
