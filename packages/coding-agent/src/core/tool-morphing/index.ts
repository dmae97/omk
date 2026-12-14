export {
	buildHandoffContextMessages,
	CROSS_PROVIDER_HANDOFF_ENV,
	type CrossProviderHandoffInput,
	type CrossProviderHandoffPacket,
	compileCrossProviderHandoffPacket,
	estimateTextTokens,
	type FailedAttemptDigest,
	HANDOFF_PACKET_MAX_TOKENS,
	HANDOFF_PACKET_SCHEMA_VERSION,
	isCrossProviderHandoffEnabled,
	shouldCompileHandoff,
} from "./cross-provider-handoff.ts";
export {
	formatMorphedPromptAppendix,
	MORPH_DIALECT_SPECS,
	type MorphDialectSpec,
	type MorphModelRef,
	resolveModelMorphFamily,
	resolveMorphDialectSpec,
} from "./model-family.ts";
export { applyCanonicalReplaceToText, renderCanonicalPatchToDialect } from "./patch-apply.ts";
export {
	parseSearchReplaceFences,
	parseStrReplaceCall,
	parseV4aApplyPatch,
	type StrReplaceInput,
} from "./patch-translators.ts";
export {
	type AppliedPatchResult,
	applyCanonicalPatchIR,
	createMorphedEditToolDefinition,
	isToolMorphingEnabled,
	PARETO_HARNESS_ENV,
	type PatchExecutionOptions,
	TOOL_MORPHING_ENV,
} from "./tool-morph-adapter.ts";
