export {
	CANONICAL_PATCH_IR_VERSION,
	type CanonicalCreateOp,
	type CanonicalDeleteOp,
	type CanonicalPatchIR,
	type CanonicalPatchOp,
	type CanonicalRenameOp,
	type CanonicalReplaceOp,
	canonicalPatchTouchedHunks,
	computeCanonicalPatchDigest,
	createCanonicalPatchIR,
	type ModelMorphFamily,
	type PatchDialect,
	parseCanonicalPatchIR,
} from "./canonical-patch-ir.ts";
export {
	explainBlockingCut,
	isBlockingVerdict,
	MAX_BLOCKING_CUT_CANDIDATES,
	minimalBlockingCut,
} from "./claims/claim-blocking-cut.ts";
export { evaluateProofClosure } from "./claims/claim-closure.ts";
export {
	ClaimGraphError,
	canonicalClaimGraph,
	rootClaimIds,
	topologicalClaimOrder,
	validateClaimGraph,
} from "./claims/claim-graph.ts";
export {
	type BlockingCutExplanation,
	CLAIM_GRAPH_SCHEMA_VERSION,
	CLAIM_VERDICT_PRECEDENCE,
	type ClaimClosureEvaluation,
	type ClaimGraph,
	type ClaimNode,
	type ClaimNodeKind,
	type ClaimRule,
	type ClaimSeverity,
	type ClaimVerdict,
	OBSERVATION_TRUST_RANK,
	type ObservationNode,
	type ObservationPolarity,
	type ObservationSource,
	type ProofClosureInput,
	type ProofClosureResult,
	type VerificationVerdict,
	type WaiverNode,
	type WitnessIndependencePolicy,
	type WorkspaceCompleteness,
} from "./claims/claim-types.ts";
export {
	type CompletionStatusContract,
	type DeriveCompletionStatusInput,
	deriveCompletionStatusContract,
	type EffectiveCompletionStatus,
	formatCompletionStatusBadge,
	type PlanProgressStatus,
	type VerificationEvidenceState,
} from "./completion-state.ts";
export { reduceRuntimeDecision } from "./decision.ts";
export { evaluateTask, ProtocolInvariantError } from "./evaluation.ts";
export {
	parseRunContract,
	parseRunStartCommand,
	type RunCheck,
	type RunContract,
	RunContractError,
	type RunPhaseBudget,
	type RunScriptedWriter,
	type RunStartCommand,
	VERIFIED_COMMAND_VERSION,
	VERIFIED_RUN_VERSION,
} from "./run-contract.ts";
export {
	MAX_RUN_DAG_TASKS,
	MAX_RUN_TASK_ATTEMPTS,
	orderRunDag,
	type RunDagTask,
	type RunDagWriter,
	runDagAncestors,
} from "./run-dag.ts";
export { parseRunPublishCommand, type RunPublishCommand, runOid } from "./run-publish.ts";
export { parseRunReconnectCommand, type RunReconnectCommand } from "./run-reconnect.ts";
export { MAX_VERIFIED_RUN_GENERATIONS, parseRunResumeCommand, type RunResumeCommand } from "./run-resume.ts";
export { parseRunTaskRetryCommand, type RunTaskRetryCommand } from "./run-task-retry.ts";
export { parseRunWriterRestartCommand, type RunWriterRestartCommand } from "./run-writer-restart.ts";
export type {
	StrictEvidenceBinding,
	StrictEvidenceCompletion,
	StrictEvidenceReport,
	StrictEvidenceSnapshot,
} from "./strict-evidence-types.ts";
export { parseStrictEvidenceBinding, parseStrictEvidenceSnapshot } from "./strict-evidence-validation.ts";
export type {
	AllCondition,
	AnyCondition,
	AttemptExecutor,
	AttemptOutcome,
	AttemptTrigger,
	ClaimCondition,
	ClaimEvaluation,
	ClaimPredicate,
	ClaimReasonCode,
	ClaimResult,
	EvaluationInput,
	EvaluationResult,
	ExecutionAttempt,
	JsonObject,
	JsonPrimitive,
	JsonValue,
	NotCondition,
	Observation,
	ObservationCondition,
	ProtocolVersion,
	RequirementLevel,
	RuntimeAction,
	RuntimeDecision,
	RuntimeDecisionInput,
	RuntimeDecisionPolicy,
	RuntimeDecisionReason,
	SemanticVerdict,
	TaskSpec,
	WaiverRecord,
} from "./types.ts";
export { PROTOCOL_VERSION } from "./types.ts";
export {
	ProtocolValidationError,
	parseEvaluationResult,
	parseExecutionAttempt,
	parseObservation,
	parseRuntimeDecision,
	parseTaskSpec,
	parseWaiverRecord,
} from "./validation.ts";
export {
	MAX_WORKBENCH_CONTROL_BYTES,
	parseWorkbenchControlFrame,
	WORKBENCH_CONTROL_VERSION,
	type WorkbenchStartControl,
} from "./workbench-control.ts";
