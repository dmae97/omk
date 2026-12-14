import type { ModelMorphFamily } from "omk-protocol";
import {
	type CrossProviderHandoffPacket,
	compileCrossProviderHandoffPacket,
	type FailedAttemptDigest,
	type MorphModelRef,
	resolveModelMorphFamily,
} from "../tool-morphing/index.ts";
import { HARNESS_PARETO_DEFAULTS } from "./defaults.ts";
import {
	type DiffAuditMetrics,
	evaluateLoopDiagnostics,
	type LoopPolicy,
	type StallDiagnostics,
	type TurnTelemetry,
} from "./stall-evaluator.ts";

export const AUTO_ESCALATION_ENV = "OMK_AUTO_ESCALATION";

export function isAutoEscalationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[AUTO_ESCALATION_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

export type EscalationPhase = "worker" | "escalated" | "racing";

export interface EscalationRouteConfig {
	readonly workerModel: MorphModelRef;
	readonly escalationModel: MorphModelRef;
	readonly maxEscalatedTurns?: number;
	readonly policy?: LoopPolicy;
}

export interface EscalationStepContext {
	readonly goalInvariants?: readonly string[];
	readonly gitDiffStat?: string;
	readonly rawHistoryTokens?: number;
	readonly audit?: DiffAuditMetrics;
}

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

function selectCrossFamilyPair(
	worker: MorphModelRef,
	escalation: MorphModelRef,
): readonly [ModelMorphFamily, ModelMorphFamily] {
	const first = resolveModelMorphFamily(escalation);
	const second = resolveModelMorphFamily(worker);
	if (first !== second) return [first, second];
	return first === "codex" ? ["codex", "claude-glm-kimi"] : [first, "codex"];
}

/**
 * Circuit-breaker model escalation controller.
 * Promotes from a low-cost worker model to an escalation model for at most
 * `maxEscalatedTurns` (default 2) turns via a compiled State Handoff Packet,
 * and immediately de-escalates once the failure signature changes or clears.
 */
export class StallEscalationController {
	private readonly config: EscalationRouteConfig;
	private readonly maxEscalatedTurns: number;
	private readonly history: TurnTelemetry[] = [];
	private readonly failedAttempts: FailedAttemptDigest[] = [];
	private phase: EscalationPhase = "worker";
	private escalatedTurnsRemaining = 0;
	private baselineSignature: string | null = null;
	private workerTurns = 0;
	private escalatedTurns = 0;
	private escalationCount = 0;
	private deescalationCount = 0;
	private raceTriggers = 0;

	constructor(config: EscalationRouteConfig) {
		this.config = config;
		this.maxEscalatedTurns = Math.max(
			1,
			Math.trunc(config.maxEscalatedTurns ?? HARNESS_PARETO_DEFAULTS.ESCALATION_MAX_TURNS),
		);
	}

	get activeModel(): MorphModelRef {
		return this.phase === "escalated" ? this.config.escalationModel : this.config.workerModel;
	}

	snapshot(): EscalationTelemetrySnapshot {
		return {
			phase: this.phase,
			activeModel: this.activeModel,
			workerTurns: this.workerTurns,
			escalatedTurns: this.escalatedTurns,
			escalationCount: this.escalationCount,
			deescalationCount: this.deescalationCount,
			raceTriggers: this.raceTriggers,
		};
	}

	recordTurn(turn: TurnTelemetry, context: EscalationStepContext = {}): EscalationStepDecision {
		this.history.push(turn);
		if (this.phase === "escalated") this.escalatedTurns += 1;
		else this.workerTurns += 1;

		const diagnostics = evaluateLoopDiagnostics(this.history, context.audit, this.config.policy);
		if (turn.verifyExitCode !== null && turn.verifyExitCode !== 0 && diagnostics.verifySignature) {
			const summary = turn.normalizedStderrTopFrames.split("\n")[0]?.trim() || "verify failed";
			this.failedAttempts.push({ hash: diagnostics.verifySignature, summary });
		}

		if (diagnostics.action === "REJECT_REWARD_HACK") {
			return { kind: "reject_reward_hack", phase: this.phase, activeModel: this.activeModel, diagnostics };
		}

		// A clean passing verification always exits escalated or racing phases back to the worker model.
		if (turn.verifyExitCode === 0 && this.phase !== "worker") {
			return this.deescalate("verify_passed", diagnostics);
		}

		if (diagnostics.action === "SPAWN_WORKTREE_RACE") {
			this.phase = "racing";
			this.raceTriggers += 1;
			const packet = this.compilePacket(this.config.workerModel, this.config.escalationModel, turn, context);
			return {
				kind: "spawn_worktree_race",
				phase: "racing",
				families: selectCrossFamilyPair(this.config.workerModel, this.config.escalationModel),
				packet,
				diagnostics,
			};
		}

		if (this.phase === "escalated") {
			if (
				this.baselineSignature !== null &&
				diagnostics.verifySignature !== null &&
				diagnostics.verifySignature !== this.baselineSignature
			) {
				return this.deescalate("signature_changed", diagnostics);
			}
			this.escalatedTurnsRemaining -= 1;
			if (this.escalatedTurnsRemaining <= 0) {
				return this.deescalate("turn_cap_reached", diagnostics);
			}
			return { kind: "stay", phase: "escalated", activeModel: this.config.escalationModel, diagnostics };
		}

		if (diagnostics.action === "ESCALATE_HANDOFF") {
			this.phase = "escalated";
			this.escalatedTurnsRemaining = this.maxEscalatedTurns;
			this.baselineSignature = diagnostics.verifySignature;
			this.escalationCount += 1;
			const packet = this.compilePacket(this.config.workerModel, this.config.escalationModel, turn, context);
			return {
				kind: "escalate",
				phase: "escalated",
				fromModel: this.config.workerModel,
				toModel: this.config.escalationModel,
				packet,
				remainingEscalatedTurns: this.escalatedTurnsRemaining,
				diagnostics,
			};
		}

		this.phase = "worker";
		return { kind: "stay", phase: "worker", activeModel: this.config.workerModel, diagnostics };
	}

	reset(): void {
		this.history.length = 0;
		this.failedAttempts.length = 0;
		this.phase = "worker";
		this.escalatedTurnsRemaining = 0;
		this.baselineSignature = null;
	}

	private deescalate(
		reason: "verify_passed" | "signature_changed" | "turn_cap_reached",
		diagnostics: StallDiagnostics,
	): EscalationStepDecision {
		this.phase = "worker";
		this.escalatedTurnsRemaining = 0;
		this.baselineSignature = null;
		this.deescalationCount += 1;
		return {
			kind: "deescalate",
			phase: "worker",
			fromModel: this.config.escalationModel,
			toModel: this.config.workerModel,
			reason,
			diagnostics,
		};
	}

	private compilePacket(
		fromModel: MorphModelRef,
		toModel: MorphModelRef,
		turn: TurnTelemetry,
		context: EscalationStepContext,
	): CrossProviderHandoffPacket {
		return compileCrossProviderHandoffPacket({
			fromModel,
			toModel,
			goalInvariants: context.goalInvariants ?? [],
			gitDiffStat: context.gitDiffStat ?? "",
			failedAttemptHashes: this.failedAttempts.slice(-8),
			lastVerifyStderr: turn.normalizedStderrTopFrames,
			rawHistoryTokens: context.rawHistoryTokens,
		});
	}
}
