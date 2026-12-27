export {
	auditFileDiffsForRewardHacking,
	auditGitWorkspaceForRewardHacking,
	type DiffAuditReport,
	type FileDiffPair,
	GOAL_AST_AUDIT_ENV,
	isGoalAstAuditEnabled,
	isTestFilePath,
	type RewardHackKind,
	type RewardHackViolation,
} from "./anti-reward-hack.ts";
export {
	type CodeToken,
	detectSourceLanguage,
	type SourceLanguage,
	tokenizeSource,
} from "./ast-lexer.ts";
export {
	GOAL_TWO_STAGE_VERIFY_ENV,
	type InferredVerifyConfig,
	inferVerifyConfig,
	isGoalTwoStageVerifyEnabled,
	listGitChangedFiles,
	planTwoStageVerification,
	resolveRelatedTestFiles,
	type TwoStagePlan,
	type VerifyRunnerKind,
} from "./autoconfig-two-stage.ts";
export {
	type ImpactedTestDistance,
	rankRelatedTests,
	resolveImpactedTestDistances,
} from "./blueprint-graph.ts";
export { extractImportSpecifiers } from "./import-extractor.ts";
export { runGoalTwoStageCheck, type TwoStageRunOptions } from "./two-stage-runner.ts";
