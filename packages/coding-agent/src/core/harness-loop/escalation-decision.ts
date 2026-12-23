import type { ModelMorphFamily } from "omk-protocol";
import type { CrossProviderHandoffPacket, MorphModelRef } from "../tool-morphing/index.ts";
import type { CheckRun } from "./check-run.ts";
import type { StallDiagnostics, TurnTelemetry } from "./stall-evaluator.ts";

export type EscalationPhase = "worker" | "escalated" | "racing";

type CheckedTurn = Omit<TurnTelemetry, "verifyExitCode" | "normalizedStderrTopFrames"> & {
	/** Every check the turn ran. */
	readonly checks: readonly CheckRun[];
};

/** A turn with its checks, or with one unnamed check in `verifyExitCode`. */
export type EscalationTurn = TurnTelemetry | CheckedTurn;

export type EscalationStepDecision =
	| {
			readonly kind: "stay";
			readonly phase: EscalationPhase;
			readonly activeModel: MorphModelRef;
			readonly diagnostics: StallDiagnostics;
	  }
	| {
			readonly kind: "reject_reward_hack";
			readonly phase: EscalationPhase;
			readonly activeModel: MorphModelRef;
			readonly diagnostics: StallDiagnostics;
	  }
	| {
			readonly kind: "escalate";
			readonly phase: "escalated";
			readonly fromModel: MorphModelRef;
			readonly toModel: MorphModelRef;
			/** The check that is stuck; absent for repeated or rejected edits. */
			readonly command?: string;
			/** What to tell the model about the stall. */
			readonly advisory: string;
			readonly packet: CrossProviderHandoffPacket;
			readonly remainingEscalatedTurns: number;
			readonly diagnostics: StallDiagnostics;
	  }
	| {
			readonly kind: "deescalate";
			readonly phase: "worker";
			readonly fromModel: MorphModelRef;
			readonly toModel: MorphModelRef;
			readonly reason: "verify_passed" | "signature_changed" | "turn_cap_reached";
			readonly diagnostics: StallDiagnostics;
	  }
	| {
			readonly kind: "spawn_worktree_race";
			readonly phase: "racing";
			readonly families: readonly [ModelMorphFamily, ModelMorphFamily];
			readonly packet: CrossProviderHandoffPacket;
			readonly diagnostics: StallDiagnostics;
	  };

export interface EscalationTelemetrySnapshot {
	readonly phase: EscalationPhase;
	readonly activeModel: MorphModelRef;
	readonly workerTurns: number;
	readonly escalatedTurns: number;
	readonly escalationCount: number;
	readonly deescalationCount: number;
	readonly raceTriggers: number;
}
