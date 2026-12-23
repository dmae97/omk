import type { ModelMorphFamily } from "omk-protocol";
import {
	type CrossProviderHandoffPacket,
	compileCrossProviderHandoffPacket,
	type MorphModelRef,
	resolveModelMorphFamily,
} from "../tool-morphing/index.ts";
import type { CheckRun } from "./check-run.ts";
import { HARNESS_PARETO_DEFAULTS } from "./defaults.ts";
import type { EscalationStepDecision, EscalationTelemetrySnapshot, EscalationTurn } from "./escalation-decision.ts";
import {
	type DiffAuditMetrics,
	isDiffAuditTampered,
	type LoopAction,
	type LoopPolicy,
	resolveLoopPolicy,
	type StallDiagnostics,
	type TurnTelemetry,
} from "./stall-evaluator.ts";
import { StallEvidence } from "./stall-evidence.ts";

export const AUTO_ESCALATION_ENV = "OMK_AUTO_ESCALATION";

export function isAutoEscalationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[AUTO_ESCALATION_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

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

function selectCrossFamilyPair(
	worker: MorphModelRef,
	escalation: MorphModelRef,
): readonly [ModelMorphFamily, ModelMorphFamily] {
	const first = resolveModelMorphFamily(escalation);
	const second = resolveModelMorphFamily(worker);
	if (first !== second) return [first, second];
	return first === "codex" ? ["codex", "claude-glm-kimi"] : [first, "codex"];
}

/** What the controller last asked for, and which check it was about. */
type Stance =
	| { readonly phase: "worker" }
	| {
			readonly phase: "escalated" | "racing";
			readonly command: string | undefined;
			readonly signature: string | null;
			readonly turnsLeft: number;
	  };

const WORKER: Stance = { phase: "worker" };

function unnamedCheck(turn: TurnTelemetry): readonly CheckRun[] {
	if (turn.verifyExitCode === null) return [];
	return [{ command: "", passed: turn.verifyExitCode === 0, output: turn.normalizedStderrTopFrames }];
}

function isAbout(command: string | undefined, run: CheckRun): boolean {
	return command === undefined || run.command === command;
}

/**
 * Circuit-breaker model escalation controller.
 * Decides once per stall to promote the worker model for at most `maxEscalatedTurns` (default 2)
 * turns, and compiles the State Handoff Packet. The caller owns any model switch.
 */
export class StallEscalationController {
	private readonly config: EscalationRouteConfig;
	private readonly maxEscalatedTurns: number;
	private readonly policy: Required<LoopPolicy>;
	private evidence: StallEvidence;
	private stance: Stance = WORKER;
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
		this.policy = resolveLoopPolicy(config.policy);
		this.evidence = new StallEvidence(this.policy);
	}

	get activeModel(): MorphModelRef {
		return this.stance.phase === "escalated" ? this.config.escalationModel : this.config.workerModel;
	}

	snapshot(): EscalationTelemetrySnapshot {
		return {
			phase: this.stance.phase,
			activeModel: this.activeModel,
			workerTurns: this.workerTurns,
			escalatedTurns: this.escalatedTurns,
			escalationCount: this.escalationCount,
			deescalationCount: this.deescalationCount,
			raceTriggers: this.raceTriggers,
		};
	}

	recordTurn(turn: EscalationTurn, context: EscalationStepContext = {}): EscalationStepDecision {
		const stance = this.stance;
		if (stance.phase === "escalated") this.escalatedTurns += 1;
		else this.workerTurns += 1;

		const runs = "checks" in turn ? turn.checks : unnamedCheck(turn);
		const seen = this.evidence.observe(turn, runs);
		// `check` is the stall a decision is about; otherwise the turn's most repeated failure.
		const diagnose = (action: LoopAction, reason: string, check = seen.failed[0]): StallDiagnostics => ({
			action,
			reason,
			stallCount: check?.failures ?? 0,
			verifySignature: check?.signature ?? null,
			editThrashIndex: seen.editThrashIndex,
			parseFailStreak: seen.parseFailStreak,
		});
		const passed = runs.filter((run) => run.passed);

		if (passed.length > 0 && isDiffAuditTampered(context.audit)) {
			const diagnostics = diagnose("REJECT_REWARD_HACK", "anti_reward_hacking_gate_triggered");
			return { kind: "reject_reward_hack", phase: stance.phase, activeModel: this.activeModel, diagnostics };
		}
		// Without a named check (repeated or rejected edits) any passing check ends the escalation.
		if (stance.phase !== "worker" && passed.some((run) => isAbout(stance.command, run))) {
			return this.deescalate("verify_passed", diagnose("CONTINUE", "verify_passed"));
		}

		const racing = this.evidence.claimRace(seen);
		if (racing) {
			this.stance = { phase: "racing", command: racing.command, signature: racing.signature, turnsLeft: 0 };
			this.raceTriggers += 1;
			const reason = `verify_stall_count=${racing.failures} >= ${this.policy.verifyStallRaceK}`;
			return {
				kind: "spawn_worktree_race",
				phase: "racing",
				families: selectCrossFamilyPair(this.config.workerModel, this.config.escalationModel),
				packet: this.compilePacket(runs, racing.command, context),
				diagnostics: diagnose("SPAWN_WORKTREE_RACE", reason, racing),
			};
		}

		if (stance.phase === "escalated") {
			const changed = seen.failed.some(
				(stall) => stall.command === stance.command && stall.signature !== stance.signature,
			);
			if (changed) return this.deescalate("signature_changed", diagnose("CONTINUE", "signature_changed"));
			if (stance.turnsLeft <= 1) {
				return this.deescalate("turn_cap_reached", diagnose("CONTINUE", "turn_cap_reached"));
			}
			this.stance = { ...stance, turnsLeft: stance.turnsLeft - 1 };
			return this.stay(diagnose("CONTINUE", "progressing"));
		}

		const advice = this.evidence.claimAdvice(seen, turn);
		if (!advice) {
			this.stance = WORKER;
			return this.stay(diagnose("CONTINUE", "progressing"));
		}
		const { check, reason, advisory } = advice;
		const command = check?.command;
		const signature = check?.signature ?? null;
		this.stance = { phase: "escalated", command, signature, turnsLeft: this.maxEscalatedTurns };
		this.escalationCount += 1;
		return {
			kind: "escalate",
			phase: "escalated",
			fromModel: this.config.workerModel,
			toModel: this.config.escalationModel,
			command,
			advisory,
			packet: this.compilePacket(runs, command, context),
			remainingEscalatedTurns: this.maxEscalatedTurns,
			diagnostics: diagnose("ESCALATE_HANDOFF", reason, check),
		};
	}

	reset(): void {
		this.evidence = new StallEvidence(this.policy);
		this.stance = WORKER;
	}

	private stay(diagnostics: StallDiagnostics): EscalationStepDecision {
		return { kind: "stay", phase: this.stance.phase, activeModel: this.activeModel, diagnostics };
	}

	private deescalate(
		reason: "verify_passed" | "signature_changed" | "turn_cap_reached",
		diagnostics: StallDiagnostics,
	): EscalationStepDecision {
		this.stance = WORKER;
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
		runs: readonly CheckRun[],
		command: string | undefined,
		context: EscalationStepContext,
	): CrossProviderHandoffPacket {
		const failure = [...runs].reverse().find((run) => !run.passed && isAbout(command, run));
		return compileCrossProviderHandoffPacket({
			fromModel: this.config.workerModel,
			toModel: this.config.escalationModel,
			goalInvariants: context.goalInvariants ?? [],
			gitDiffStat: context.gitDiffStat ?? "",
			failedAttemptHashes: this.evidence.failedAttempts(),
			lastVerifyStderr: failure?.output ?? "",
			rawHistoryTokens: context.rawHistoryTokens,
		});
	}
}
