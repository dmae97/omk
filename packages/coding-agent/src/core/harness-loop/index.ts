export type { CheckRun } from "./check-run.ts";
export { HARNESS_PARETO_DEFAULTS } from "./defaults.ts";
export {
	AUTO_ESCALATION_ENV,
	type EscalationRouteConfig,
	type EscalationStepContext,
	isAutoEscalationEnabled,
	StallEscalationController,
} from "./escalation-controller.ts";
export type {
	EscalationPhase,
	EscalationStepDecision,
	EscalationTelemetrySnapshot,
	EscalationTurn,
} from "./escalation-decision.ts";
export {
	type AutoEscalationExtensionOptions,
	createAutoEscalationExtension,
	ESCALATION_MODEL_ENV,
	extractHunksFromToolArgs,
	HARNESS_ESCALATION_EVENT,
} from "./escalation-extension.ts";
export {
	computeEditThrashIndex,
	computeParseFailureStreak,
	computeVerifyStallCount,
	type DiffAuditMetrics,
	evaluateLoopAction,
	evaluateLoopDiagnostics,
	isDiffAuditTampered,
	type LoopAction,
	type LoopPolicy,
	normalizeVerifySignature,
	type StallDiagnostics,
	type TurnTelemetry,
} from "./stall-evaluator.ts";
